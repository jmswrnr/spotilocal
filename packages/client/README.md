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
- **Active on demand:** Enable **Allow fetching extra metadata** in Spotilocal Preferences → **Local Server & Widget** → **Advanced** to pre-resolve upcoming queue tracks (including relinked releases), fetch `audio`, `stats`, `genres`, `catalog`, `waveform`, `beats`, `vocals`, `album`, full `artist`, and full `context`, enrich `canvas` with `poster` / `artist` / `uploadedBy`, and actively fetch `colors` / `widescreen` across scopes. `lyrics` is always passive-only. Active fetching sends additional metadata requests through the user's Spotify session, so it stays off by default; turning the toggle off clears actively fetched entries immediately while keeping passively captured data intact.

Check `health.capabilities` (`{ extraMetadata, passiveLyrics, playbackControl, search }`) before prompting the user:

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
| `waveform`   | Active           | `getTrackMeta(state, itemOrUri?)?.waveform` + `sampleWaveformAt` / `getWaveformWindow` / `downsampleWaveform` | `SpotilocalWaveform` (tracks): 3-band energy timeline with `peaks`, `lows`, `mids`, `highs` (`Uint8Array`, raw `0..255`), `sampleRate`, `sampleWindowSizeMs` (ms per sample), `sampleCount`, and `durationMs`. Downsampled by `waveformBins`. See [Working with waveforms](#working-with-waveforms).                    |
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

| Scope       | Items sent to client                                                                           | Live WS server-cache lookahead                                                                                                                                                          |
| ----------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'current'` | `state.current` + both decks (`transition.from` and `transition.to`) during active transitions | Default (and used by `meta: true`). Pre-warms `queue[0]` (and distinct upcoming `transition.to`) at low priority so track changes & transitions are instant with zero extra WS traffic. |
| `'next'`    | `'current'` + immediate next item (`queue[0]` and distinct upcoming `transition.to`)           | Fetches `queue[0]` at high priority even when `queue` is `0`, and pre-warms `queue[1]` at low priority so an "Up Next" display is instant on track change.                              |
| `'queue'`   | `'next'` + visible items in `state.queue`                                                      | Pair with `queue: N` (`1..20`). Pre-warms `+2` lookahead tracks past the visible queue (or past the 5-track unbinned cap) at low priority.                                              |
| `'all'`     | `'queue'` + visible items in `state.previous`                                                  | Pair with `previous: N` (`1..20`) to include session recents; uses the same forward lookahead as `'queue'` (or `'next'` when `queue` is `0`).                                           |

- **Server-side lookahead vs one-shot HTTP:** On live WebSockets, Spotilocal automatically pre-warms upcoming tracks in its server cache according to your scope (so plain `meta: ['waveform']` is already warm when the next song or transition starts without extra WebSocket traffic). One-shot `GET /api/state?meta=...` requests fetch only the requested scope with no background lookahead.
- **`context` & item support:** `context` always targets the active `state.context` regardless of scope suffix, supporting playlists (including legacy `spotify:user:...:playlist:...` URIs), albums, artists, shows, audiobooks, stations, genres (`spotify:genre:...`), and playlist-backed DJ. Personal/virtual contexts (`liked_songs`, `your_episodes`, `local_files`, `search`, `collection`), single-item contexts (`track`, `episode`), `unknown`, and non-standard `spotify:section:...` / `spotify:dj:...` URIs resolve to `null` when active fetching is on (or are omitted when off). `colors` and `widescreen` also work on podcast episodes and audiobook chapters; all other track fields, `album`, and `artist` are track-only. Local files (`isLocal: true`) and ads are always skipped.
- **Timeline sizing (`waveformBins`) & caps:** Pass `waveformBins` (`1..4096`) to max-pool both `waveform` and `vocals` on the server — ideal for compact full-track scrubber bars (e.g. `120`–`400` bins) or multi-track queues. Omit `waveformBins` if you want high-resolution real-time sampling (`sampleWaveformAt`, `sampleVocalsAt`), scrolling waveforms (`getWaveformWindow`), or client-side `'mean'` / `'rms'` pooling (`downsampleWaveform(waveform, 240, 'mean')`). Without `waveformBins`, full-resolution `waveform` and `vocals` sent over WebSocket are capped to the top 5 prioritized tracks (`current`, active transition decks, `next`, then `queue` / `previous`), while the server still pre-warms lookahead tracks in cache. On `/api/state` and `?patches=false` WebSockets, timeline scopes (`waveform`, `beats`, `vocals`) `'queue'` and `'all'` are capped to `'next'`. See [Working with waveforms](#working-with-waveforms) for a full guide.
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

## Working with waveforms

Requires **Allow fetching extra metadata** in Spotilocal Preferences and `?meta=waveform` (or `meta: ['waveform']`). Plain `'current'` scope already includes both decks during active Mix/Crossfade transitions and pre-warms `queue[0]` on the server so track changes are instant.

### What's inside `SpotilocalWaveform`

```ts
type SpotilocalWaveform = {
  sampleRate: number // source audio sample rate (typically 44100 Hz; informational only)
  sampleWindowSizeMs: number // ms per sample bin (typically 20 ms = 50 Hz unbinned, or durationMs / sampleCount)
  sampleCount: number // ~9,000 for a 3-min track at 20 ms/sample, or <= waveformBins when binned
  durationMs: number // full uncropped track duration covered by this waveform (sampleCount * sampleWindowSizeMs)
  peaks: Uint8Array // 0..255 unsigned overall peak magnitude (read-only)
  lows: Uint8Array // 0..255 unsigned low-frequency (bass) magnitude (read-only)
  mids: Uint8Array // 0..255 unsigned mid-frequency (vocals/body) magnitude (read-only)
  highs: Uint8Array // 0..255 unsigned high-frequency (treble/hi-hats) magnitude (read-only)
}
```

Four things that commonly trip people up:

1. **Unsigned magnitudes (`0..255`), not signed PCM (`-1..1`):** Every byte is a non-negative energy magnitude. To draw a symmetric bar or ribbon waveform, mirror each height above and below a centerline (`centerY ± halfHeight`). Treat all four `Uint8Array` arrays as **read-only** — they are shared across state snapshots and zero-copy `getWaveformWindow` views.
2. **Use `sampleWindowSizeMs`, not `sampleRate`:** `sampleRate` is the original audio rate (`44100`). Each array entry covers `sampleWindowSizeMs` milliseconds (`[i * sampleWindowSizeMs, (i + 1) * sampleWindowSizeMs)`), so timestamp `t` maps to `Math.floor(t / waveform.sampleWindowSizeMs)`.
3. **Never use `frame.progress` (or `fromProgress` / `toProgress`) on a waveform:** During Crossfade and Spotify Mix transitions, Spotify crops `state.durationMs` / `frame.durationMs` (for example, 5 seconds shorter during a 5 s crossfade), while `waveform.durationMs` always covers the **full uncropped track**. Always position playheads against `waveform.durationMs`:
   ```ts
   const wfDurationMs = waveform.durationMs || frame.durationMs
   const wfProgress = wfDurationMs > 0 ? Math.min(1, Math.max(0, positionMs / wfDurationMs)) : 0
   ```
4. **Not normalized to `255` per track (optional per-track peak normalization):** Real Spotify waveforms keep headroom — observed tracks often peak well below `200` (e.g. `peaks` max ~`194`, mean ~`65`, with `lows` strongest on ~75% of samples and `mids` / `highs` notably lower). Divide by `255` if you want quiet tracks to look quieter than loud ones, or compute a per-track `maxPeak` once per `waveform` reference when you want every track to fill full height:
   ```ts
   function getPeakScale(wf: SpotilocalWaveform, minFloor = 64): number {
     let maxPeak = minFloor // floor prevents near-silent intros/tracks from blowing up noise
     for (let i = 0; i < wf.sampleCount; i++) {
       if (wf.peaks[i] > maxPeak) maxPeak = wf.peaks[i]
     }
     return 1 / maxPeak
   }
   ```

### `peaks` vs `lows` / `mids` / `highs`

On raw and max-pooled waveforms, **`peaks[i] === Math.max(lows[i], mids[i], highs[i])`**. `peaks` is not a 4th independent frequency band — it is the precomputed outer envelope across the three bands. (With client-side `downsampleWaveform(wf, bins, 'mean' | 'rms')`, `peaks` is pooled independently from the raw `peaks` envelope, so `peaks[b] >= Math.max(lows[b], mids[b], highs[b])`.)

You do **not** need to draw `peaks` alongside `lows` / `mids` / `highs`. Pick the style that matches your UI:

| Visual style                                          | Channels to read                                 | Rendering tips                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Monochrome / single-color** (SoundCloud / scrubber) | `peaks` only                                     | Simplest and fastest — ignore `lows`/`mids`/`highs`.                                                                                                                                                                                                                                                                                          |
| **Overlaid 3-band** (DJ / Rekordbox 3-band)           | `lows`, `mids`, `highs` (skip `peaks`)           | Paint **back-to-front: `lows` → `mids` → `highs`** using a shared `peakScale` across all three bands (don't normalize each band independently, or `mids`/`highs` will overpower `lows`). `lows` dominates ~75% of samples, so drawing `highs` last keeps crisp treble transients visible on top of bass.                                      |
| **RGB frequency-colored** (Pioneer / Serato RGB)      | `peaks` (height) + `lows`/`mids`/`highs` (color) | Use `peaks[i]` for bar height and blend `(lows, mids, highs)` into R/G/B (or a custom 3-stop palette). **Use `'mean'` or `'rms'` pooling** from full-res (`downsampleWaveform(wf, bins, 'mean')`) — heavy max-pooling lets peaks from different instants in the same bin saturate all three channels and desaturate colors toward white/gray. |
| **Stacked 3-band**                                    | `lows`, `mids`, `highs` (skip `peaks`)           | Stack `lows + mids + highs` vertically (scaled by `max(lows[i] + mids[i] + highs[i])` or `255 * 3`) to show relative spectral weight per bar.                                                                                                                                                                                                 |

### Pattern 1: Full-track overview scrubber (SVG single-`<path>` + React ref pattern)

If you only need a full-track overview bar, pass a fixed `waveformBins` (e.g. `200`) so the server sends ~1.2 KB instead of ~48 KB for a 3-minute track (or 150+ KB on 10-minute tracks). Build **one SVG `<path>`** per layer (never one `<rect>` per sample) and divide by `Math.max(1, wf.sampleCount)` so short tracks with fewer samples than `waveformBins` still fill the full width:

```ts
import type { SpotilocalWaveform } from '@spotilocal/client'

/** Build a single mirrored SVG path (`0..width` × `0..height`) from `waveform.peaks`. */
function buildWaveformPath(wf: SpotilocalWaveform, width: number, height: number): string {
  const count = Math.max(1, wf.sampleCount)
  const step = width / count
  const barWidth = Math.max(1, step * 0.72)
  const midY = height / 2
  const scale = getPeakScale(wf)
  const parts: string[] = []

  for (let i = 0; i < wf.sampleCount; i++) {
    const h = Math.max(1, wf.peaks[i] * scale * midY)
    const x = (i * step + (step - barWidth) / 2).toFixed(2)
    const top = (midY - h).toFixed(2)
    const barH = (h * 2).toFixed(2)
    parts.push(`M${x} ${top}h${barWidth.toFixed(2)}v${barH}h-${barWidth.toFixed(2)}Z`)
  }
  return parts.join('')
}
```

In React, memoize the path on **`waveform` identity** (Spotilocal preserves `===` across playback patches) and update only the `<clipPath>` rect via a ref at 60fps — zero 60fps React re-renders:

```tsx
import { useEffect, useId, useMemo, useRef } from 'react'
import type { SpotilocalClient, SpotilocalWaveform } from '@spotilocal/client'

const WIDTH = 360
const HEIGHT = 40

export function WaveformScrubber({
  client,
  waveform,
  accent = '#1ed760'
}: {
  client: SpotilocalClient
  waveform: SpotilocalWaveform | null | undefined
  accent?: string
}) {
  const clipId = useId()
  const clipRectRef = useRef<SVGRectElement>(null)
  const fallbackFillRef = useRef<HTMLDivElement>(null)

  const pathD = useMemo(
    () => (waveform ? buildWaveformPath(waveform, WIDTH, HEIGHT) : ''),
    [waveform]
  )

  useEffect(() => {
    return client.onFrame((frame) => {
      if (waveform && clipRectRef.current) {
        const wfDurationMs = waveform.durationMs || frame.durationMs
        const wfProgress =
          wfDurationMs > 0 ? Math.min(1, Math.max(0, frame.positionMs / wfDurationMs)) : 0
        clipRectRef.current.setAttribute('width', String(wfProgress * WIDTH))
      } else if (fallbackFillRef.current) {
        fallbackFillRef.current.style.transform = `scaleX(${frame.progress})`
      }
    })
  }, [client, waveform])

  // Graceful fallback when unavailable (`undefined`: loading, setting off, podcasts/local files; `null`: track has no waveform)
  if (!waveform) {
    return (
      <div style={{ width: WIDTH, height: 4, background: 'rgba(255,255,255,0.16)' }}>
        <div
          ref={fallbackFillRef}
          style={{
            height: '100%',
            background: accent,
            transformOrigin: 'left center',
            transform: 'scaleX(0)'
          }}
        />
      </div>
    )
  }

  return (
    <svg width={WIDTH} height={HEIGHT} viewBox={`0 0 ${WIDTH} ${HEIGHT}`}>
      <defs>
        <clipPath id={clipId}>
          <rect ref={clipRectRef} x={0} y={0} width={0} height={HEIGHT} />
        </clipPath>
      </defs>
      <path d={pathD} fill="rgba(255,255,255,0.24)" />
      <path d={pathD} fill={accent} clipPath={`url(#${clipId})`} />
    </svg>
  )
}
```

### Pattern 2: 60fps scrolling 3-band waveform (Canvas 2D + `getWaveformWindow` + optional `beats`)

Omit `waveformBins` so you get full-resolution (~50 Hz) waveforms. `getWaveformWindow` returns zero-copy `Uint8Array.subarray` views in raw **`0..255`**. Always position each sample from its timestamp (`startTimeMs + i * sampleWindowSizeMs`) rather than `i / win.sampleCount` so scrolling is sub-sample smooth and lead-in/outro empty space renders accurately:

```ts
import {
  createSpotilocalClient,
  getTrackMeta,
  getWaveformWindow,
  type SpotilocalBeats,
  type SpotilocalWaveform
} from '@spotilocal/client'

const WINDOW_MS = 8_000 // 8 seconds visible across canvas
const PLAYHEAD_ANCHOR = 0.5 // 0.5 = centered; use e.g. 0.25 for an off-center DJ cue view

function drawScrollingWaveform(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  waveform: SpotilocalWaveform,
  beats: SpotilocalBeats | null | undefined,
  positionMs: number,
  peakScale: number
) {
  ctx.clearRect(0, 0, width, height)

  // Shift centerMs for off-center DJ anchor (`anchor === 0.5` reduces to `centerMs = positionMs`)
  const centerMs = positionMs + (0.5 - PLAYHEAD_ANCHOR) * WINDOW_MS
  const win = getWaveformWindow(waveform, centerMs, WINDOW_MS)
  if (!win) return

  // Optional beat & downbeat gridlines inside the same [windowStartMs, windowEndMs] span
  if (beats) {
    for (let b = 0; b < beats.count; b++) {
      const t = beats.timesMs[b]
      if (t < win.windowStartMs) continue
      if (t > win.windowEndMs) break
      const x = ((t - win.windowStartMs) / WINDOW_MS) * width
      const isDownbeat = beats.beatInBar[b] === 1
      ctx.fillStyle = isDownbeat ? 'rgba(255,255,255,0.34)' : 'rgba(255,255,255,0.12)'
      ctx.fillRect(x, 0, isDownbeat ? 1.5 : 1, height)
    }
  }

  // Paint overlaid 3-band continuous mirrored polygons back-to-front: lows -> mids -> highs
  const midY = height / 2
  const maxHalfH = midY - 2
  const step = win.sampleWindowSizeMs
  const xLeft = ((win.startTimeMs - win.windowStartMs) / WINDOW_MS) * width
  const xRight =
    ((win.startTimeMs + win.sampleCount * step - win.windowStartMs) / WINDOW_MS) * width
  const layers: Array<[Uint8Array, Uint8Array, string]> = [
    [waveform.lows, win.lows, '#2653ff'],
    [waveform.mids, win.mids, '#b86f28'],
    [waveform.highs, win.highs, '#fff1d6']
  ]

  if (win.sampleCount > 0) {
    for (const [srcBand, band, color] of layers) {
      const totalSamples = Math.min(waveform.sampleCount, srcBand.length)
      // Anchor outer edges to the midpoint with adjacent samples mid-track to avoid viewport pinching
      const hLeft =
        win.startIndex > 0
          ? 0.5 * (srcBand[win.startIndex - 1] + band[0]) * peakScale * maxHalfH
          : 0
      const hRight =
        win.endIndex < totalSamples
          ? 0.5 * (band[win.sampleCount - 1] + srcBand[win.endIndex]) * peakScale * maxHalfH
          : 0

      ctx.fillStyle = color
      ctx.beginPath()
      ctx.moveTo(xLeft, midY - hLeft)
      for (let i = 0; i < win.sampleCount; i++) {
        const x = ((win.startTimeMs + (i + 0.5) * step - win.windowStartMs) / WINDOW_MS) * width
        ctx.lineTo(x, midY - band[i] * peakScale * maxHalfH)
      }
      ctx.lineTo(xRight, midY - hRight)
      ctx.lineTo(xRight, midY + hRight)
      for (let i = win.sampleCount - 1; i >= 0; i--) {
        const x = ((win.startTimeMs + (i + 0.5) * step - win.windowStartMs) / WINDOW_MS) * width
        ctx.lineTo(x, midY + band[i] * peakScale * maxHalfH)
      }
      ctx.lineTo(xLeft, midY + hLeft)
      ctx.closePath()
      ctx.fill()
    }
  }

  // Playhead line at PLAYHEAD_ANCHOR
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(PLAYHEAD_ANCHOR * width - 1, 0, 2, height)
}

const client = createSpotilocalClient({ meta: ['waveform', 'beats'] })
let cachedWf: SpotilocalWaveform | null = null
let cachedScale = 1 / 255

// Resize canvas for `devicePixelRatio` on mount / ResizeObserver, NOT inside `onFrame`.
client.onFrame((frame, state) => {
  const meta = getTrackMeta(state, frame.item)
  const wf = meta?.waveform
  if (!wf) {
    ctx.clearRect(0, 0, cssWidth, cssHeight)
    return
  }
  if (wf !== cachedWf) {
    cachedWf = wf
    cachedScale = getPeakScale(wf)
  }
  drawScrollingWaveform(ctx, cssWidth, cssHeight, wf, meta?.beats, frame.positionMs, cachedScale)
})

client.connect()
```

### Pattern 3: Real-time reactive levels (`sampleWaveformAt`) & dual-deck Mix waveforms

- **Live reactive meters / glow / LEDs:** `sampleWaveformAt(waveform, positionMs)` performs a clamped floor lookup and divides by `255` for you, returning `{ peak, low, mid, high, index }` in `[0, 1]` (or `null` when unavailable):
  ```ts
  const sample = sampleWaveformAt(meta?.waveform, frame.positionMs)
  if (sample) {
    glowEl.style.opacity = String(0.25 + sample.low * 0.75) // bass-reactive glow
  }
  ```
- **Dual-deck Mix / Crossfade waveforms:** `'current'` scope already includes both `transition.from` and `transition.to` during an active transition. Look up each deck's waveform separately and drive each with its own millisecond timestamp (`fromPositionMs` / `toPositionMs` — **not** `fromProgress` / `toProgress`). Combine with `evaluateCurve` (see [`examples/mix-dual-deck.ts`](https://github.com/jmswrnr/spotilocal/blob/main/examples/mix-dual-deck.ts)) if you also want to modulate band heights by live Mix volume/EQ curves:
  ```ts
  if (frame.transition) {
    const wfFrom = getTrackMeta(state, frame.transition.from)?.waveform
    const wfTo = getTrackMeta(state, frame.transition.to)?.waveform
    if (wfFrom) renderDeck('A', wfFrom, frame.transition.fromPositionMs)
    if (wfTo) renderDeck('B', wfTo, frame.transition.toPositionMs)
  }
  ```

### Performance & rendering best practices

- **Choose `waveformBins` vs client-side `downsampleWaveform`:**
  - Only drawing a compact overview scrubber (or waveforms for a queue)? Set `waveformBins: 240` — Spotilocal max-pools on the server and cuts payload size ~35× on a 3-minute track (~1.4 KB vs ~48 KB, and 100×+ on long 10-minute tracks).
  - Drawing a scrolling waveform (`getWaveformWindow`), live reactive levels (`sampleWaveformAt`), or RGB-colored bars needing `'mean'` / `'rms'` pooling? Omit `waveformBins` to receive full resolution (~50 Hz), and derive any overview scrubber client-side with `downsampleWaveform(wf, 240, 'mean')` (memoized on `wf` identity).
- **Use fixed `waveformBins` values (never live `ResizeObserver` pixel widths):** The server caches up to **4** binned variants per track (`MAX_BINNED_VARIANTS_PER_ENTRY = 4`) before evicting older bin counts and recomputing. Pick a constant like `120`, `240`, or `320` and scale it smoothly in SVG/Canvas.
- **`waveformBins` also bins `vocals`:** On the same connection, `waveformBins` downsamples both `waveform` and `vocals`. If you need full-resolution `vocals` alongside a compact waveform overview, omit `waveformBins` and call `downsampleWaveform` client-side.
- **5-track unbinned cap:** Without `waveformBins`, full-resolution `waveform` and `vocals` over WebSocket are capped to the top **5** prioritized tracks (even if `queue: 10`). Pass `waveformBins` whenever you render waveforms for a longer visible queue.
- **Memoize on `waveform` object identity:** Spotilocal keeps `waveform` `===` identical across position/playback patches. Cache SVG paths, downsampled waveforms, and per-track peak scales keyed on `waveform` so nothing recomputes at 60fps.
- **SVG: 1 `<path>` per band, never 1 `<rect>` per sample:** Thousands of SVG DOM elements stall OBS Browser Source compositing; a single `<path>` per band keeps DOM cost constant.
- **OBS transparent Browser Sources (`isolation: isolate`):** If you use `mix-blend-mode` on waveform overlays over a transparent OBS background, put `isolation: isolate` on the card container so blend modes composite against the card rather than punching through the transparent backdrop.
- **Always handle `undefined` and `null` gracefully:** `meta?.waveform` is `undefined` while loading, when **Allow fetching extra metadata** is disabled, or on non-track/local items (podcasts, audiobook chapters, local files), and `null` only when Spotify confirms no waveform is available for a track. Fall back cleanly to a plain `frame.progress` bar (and if you show a loading indicator on `undefined`, gate it on `item.type === 'track' && !item.isLocal`).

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
| `toSpotifyUri(input)`             | Normalizes a Spotify URI, `open.spotify.com` share/embed/locale URL (including `/genre/...` and `/collection/...`), or `{ uri }` object into a canonical `spotify:...` URI (`null` if invalid).                                                                  |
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
| `downsampleWaveform(waveform, bins, mode?)`       | Downsamples a `SpotilocalWaveform` client-side to `bins` bins using `mode` (`'max'` default, `'mean'`, or `'rms'`; `sampleWindowSizeMs = durationMs / bins`; returns `waveform` unchanged when `bins >= sampleCount`).                    |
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

### One-off HTTP reads, playback control & search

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

// Requires "Allow catalogue search" in Preferences
if (health.capabilities.search) {
  const results = await searchSpotilocal('Daft Punk', { limit: 5 })
  const firstTrack = results.items[0]

  // Requires "Allow playback control" in Preferences
  if (firstTrack && health.capabilities.playbackControl) {
    await sendSpotilocalCommand({ command: 'queue_add', uri: firstTrack.uri })
  }
}

// Convert open.spotify.com share links (including /intl-xx/ and /embed/) to canonical spotify: URIs
const uri = toSpotifyUri('https://open.spotify.com/intl-en/track/4cOdK2wGLETKBW3PvgPWqT?si=abc')
```

All standalone HTTP helpers accept `{ baseUrl?, host?, port?, fetch?, signal? }` and throw `SpotilocalClientError` on HTTP errors (with `err.status`, `err.apiCode`, `err.retryAfterMs`, and `err.upstreamStatus` when reported by the server). `fetchSpotilocalState` also validates `schemaVersion`, auto-decodes `meta` timelines, accepts `{ transitions?, curves?, queue?, previous?, devices?, meta?, waveformBins? }`, and waits up to `1.5s` on a cold cache when active metadata fetching is enabled.

### Playback control, queue management & search on `client`

Every HTTP action is also available directly on `createSpotilocalClient(...)` (even without calling `client.connect()`), reusing its configured `host`/`port`/`baseUrl`/`url`/`fetch`. HTTP rejections reject only the returned Promise and never emit to `client.onError`.

```ts
const client = createSpotilocalClient({ port: 24872, queue: 20, devices: true })

// Transport controls (active Spotify Connect device)
await client.togglePlay()
await client.pause()
await client.resume()
await client.skipNext()
await client.skipPrevious() // default allowSeeking: true (restarts track if past ~3s)
await client.skipPrevious({ allowSeeking: false }) // always jumps to previous track (third-party Connect speakers may ignore this)
await client.seek(45_000)
await client.setVolume(0.65) // normalized 0..1 (matches state.device.volume)
await client.setShuffle('smart') // boolean or 'off' | 'on' | 'smart'
await client.setRepeat('context') // 'off' | 'context' | 'track'

// Spotify Connect device management (opt in with `{ devices: true }`; gated on "Allow playback control")
// `state.devices` lists online Connect devices (`{ id, name, type, volume, supportsVolume, isActive, isRestricted }`,
// excluding Spotilocal's hidden background player) even while `state.device` is `null` (idle).
const idleSpeaker = client.getState()?.devices?.find((d) => !d.isActive && !d.isRestricted)
if (idleSpeaker) {
  await client.transfer(idleSpeaker.id) // transfer keeping current play/pause state (`restore_paused: 'restore'`)
  await client.transfer(idleSpeaker.id, { play: true }) // transfer & resume (`restore_paused: 'resume'`)
  await client.transfer(idleSpeaker.id, { play: false }) // transfer paused (`restore_paused: 'pause'`)

  // Optional `deviceId` on `play`, `resume`, `togglePlay`, and `setVolume`:
  await client.setVolume(0.5, { deviceId: idleSpeaker.id }) // adjust volume directly without transferring
  await client.resume({ deviceId: idleSpeaker.id }) // transfers with `restore_paused: 'resume'` if not active
  await client.togglePlay({ deviceId: idleSpeaker.id }) // toggles play/pause if active, or transfers & resumes target device (even if another device is playing)
}

// Play replaces the active context ("Next from:") while preserving the user queue ("Next in queue").
// Pass `contextUri` to play a specific track inside a playlist/album without losing the playlist context,
// and optional `deviceId` to start playback directly on a specific Connect device.
await client.play('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT')
await client.play('spotify:track:4cOdK2wGLETKBW3PvgPWqT', {
  contextUri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M',
  positionMs: 15_000,
  deviceId: idleSpeaker?.id
})

// Jump directly to an upcoming item in `state.queue` without replacing the active context
const nextUid = client.getState()?.queue[2]?.uid
if (nextUid) {
  await client.skipTo(nextUid)
}

// Queue management (`beforeUid`/`afterUid` and `move` target user-queued items with `source === 'queue'`)
const hits = await client.search('Solidground HANA', { limit: 5 })
await client.queue.add(hits.items[0]) // end of user queue
await client.queue.add(hits.items[0], { position: 'front' })
await client.queue.add(hits.items[0], { afterUid: 'q123' })
await client.queue.move('q456', { position: 'front' })
await client.queue.remove('q456')
await client.queue.clear()
```

> **Browser origins & rate limiting:** Raw `file://` pages (`Origin: null`) work for read-only WebSocket and `/api/state`, but are intentionally rejected with `403 forbidden_origin` on `/api/command` and `/api/search` — serve interactive browser UIs from `http://localhost`, an OBS Local file Browser Source (`http://absolute`), or a non-browser runtime (Node/Python/Streamer.bot). Debounce continuous volume/seek slider drags (~`100–200ms`) or commit on pointer release to avoid `429 rate_limited`.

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

`createSpotilocalClient(options?)` connects to `ws://127.0.0.1:24872`, merges `patch` updates, validates `schemaVersion`, and reconnects with jittered exponential backoff.

| Option                | Default                | Description                                                                                                                                                                      |
| --------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `port`                | `24872`                | Spotilocal local server port (`SPOTILOCAL_DEFAULT_PORT`).                                                                                                                        |
| `host`                | `'127.0.0.1'`          | Hostname to connect to.                                                                                                                                                          |
| `url`                 | `ws://<host>:<port>`   | Full WebSocket URL (overrides `host` and `port`, and derives HTTP `baseUrl` when omitted).                                                                                       |
| `baseUrl`             | `http://<host>:<port>` | Base HTTP URL (overrides `host` and `port`, and derives WS `url` when omitted).                                                                                                  |
| `fetch`               | `globalThis.fetch`     | Custom `fetch` implementation for HTTP methods (`play`, `search`, `fetchHealth`, `fetchState`, etc.).                                                                            |
| `transitions`         | `true`                 | Include Mix/Crossfade `transition` data (`false` strips `transition` and `transitionIn`).                                                                                        |
| `curves`              | `false`                | Opt in to Spotify Mix `curves` and `effects` polylines on `transition`.                                                                                                          |
| `queue`               | `0`                    | Opt in to upcoming `queue` items: `false`/`0` (off), `true` (`5` items), or `1..20`.                                                                                             |
| `previous`            | `0`                    | Opt in to recently played `previous` items: `false`/`0` (off), `true` (`5` items), or `1..20`.                                                                                   |
| `devices`             | `false`                | Opt in to online Spotify Connect devices (`state.devices`, requires **Allow playback control**; omitted when false, returns `[]` when disabled).                                 |
| `meta`                | -                      | Opt in to `state.meta`: `true` (all 14 fields at `'current'` scope), array of `'field'` / `'field:scope'` specs, or field-to-scope map. See [Metadata fields](#metadata-fields). |
| `waveformBins`        | -                      | Downsample `waveform` and `vocals` to `1..4096` max-pooled bins on the server.                                                                                                   |
| `WebSocket`           | `globalThis.WebSocket` | Custom WebSocket constructor (pass `ws` on Node.js 18 / 20).                                                                                                                     |
| `reconnect`           | `true`                 | Reconnect automatically when the socket closes.                                                                                                                                  |
| `reconnectMinDelayMs` | `1000`                 | Initial reconnect delay in ms (jittered between 50% and 100%).                                                                                                                   |
| `reconnectMaxDelayMs` | `15000`                | Maximum reconnect delay in ms.                                                                                                                                                   |
| `connectTimeoutMs`    | `10000`                | Opening handshake timeout in ms before closing and retrying (`0` disables).                                                                                                      |
| `onState`             | -                      | Initial state listener.                                                                                                                                                          |
| `onStatusChange`      | -                      | Initial connection status listener.                                                                                                                                              |
| `onError`             | -                      | Initial `SpotilocalClientError` listener.                                                                                                                                        |

**Methods:** `connect()`, `disconnect()`, `getState()`, `getFrame(nowOrOptions?)`, `getStatus()`, `subscribe(fn, options?)`, `onFrame(fn, options?)`, `onStatusChange(fn)`, `onError(fn)`, `play(target, opts?)`, `resume(opts?)`, `pause(opts?)`, `togglePlay(opts?)`, `skipNext(opts?)`, `skipPrevious(opts?)`, `skipTo(uid, opts?)`, `seek(ms, opts?)`, `setVolume(0..1, opts?)`, `setShuffle(mode, opts?)`, `setRepeat(mode, opts?)`, `transfer(deviceId, opts?)`, `queue.{add, move, remove, clear}`, `search(query, opts?)`, `sendCommand(cmd, opts?)`, `fetchHealth(opts?)`, `fetchState(opts?)`.

On **Node.js 18 / 20** without a global `WebSocket`, install `ws` and pass `createSpotilocalClient({ WebSocket })`.

### Subpath exports

- `@spotilocal/client` — WebSocket client, HTTP fetchers, helpers, types, and constants.
- `@spotilocal/client/helpers` — All playback, metadata, URI, timeline, lyrics, and patch helpers (`"sideEffects": false`).
- `@spotilocal/client/types` — TypeScript types and constants (`SPOTILOCAL_SCHEMA_VERSION`, `SPOTILOCAL_DEFAULT_PORT`).

## Examples

Runnable recipes live in [`examples/`](https://github.com/jmswrnr/spotilocal/tree/main/examples):

- **OBS Browser Source (`obs-overlay.html`)** — Single-file overlay rendering tracks, a 60fps progress bar, and eased transitions.
- **Waveform Overlay (`waveform-overlay.html`)** — Single-file OBS overlay combining a 60fps centered scrolling 3-band Canvas waveform (with optional beat gridlines) and a single-`<path>` SVG overview scrubber, with automatic fallback when waveforms are unavailable.
- **React (`react-overlay.tsx`)** — Ref-driven 60fps progress and transition crossfades with zero 60fps React re-renders.
- **Node.js CLI / daemon (`node-daemon.mjs`)** — Terminal now-playing and live transition display with `intervalMs` polling.
- **DJ / Mix dual-deck (`mix-dual-deck.ts`)** — Dual-deck controller sampling Spotify's raw Mix volume/EQ/filter curves (`evaluateCurve`) and upcoming queue transitions.

> **Disclaimer:** Spotilocal is an independent open-source project not affiliated with Spotify. It relies on Spotify Web Player internals that may change at any time, so optional data, playback control, and search are best-effort and may be missing or unavailable.

## License

MIT
