# Extended Metadata Reference

Request extended metadata (`state.meta`) by passing `meta` to `createSpotilocalClient` or `fetchSpotilocalState`, or `?meta=` on `/api/state` and WebSocket connections. You can also request track metadata on demand via `GET /api/lookup?uri=...&meta=...` (`client.lookup()` / `lookupSpotilocal()`, supporting all fields except `context`). When omitted, `meta` is absent.

All fields live inside four URI-keyed buckets on `state.meta` (each field's full sample payload is shown in the sections below):

```json
{
  "tracks": { "spotify:track:1a2b3c4d5e6f7g8h9i0j1k": { "...": "SpotilocalTrackMeta" } },
  "albums": { "spotify:album:2b3c4d5e6f7g8h9i0j1k2l": { "...": "SpotilocalAlbumMeta" } },
  "artists": { "spotify:artist:3c4d5e6f7g8h9i0j1k2l3m": { "...": "SpotilocalArtistMeta" } },
  "contexts": { "spotify:playlist:4d5e6f7g8h9i0j1k2l3m4n": { "...": "SpotilocalContextMeta" } }
}
```

## Passive vs active fetching

- Passive (default): zero extra Spotify requests. Reads `colors`, `widescreen`, `lyrics`, basic `canvas` (`url`, `type`), and visual fields (`images`, `colors`, `banner`) on `artist` and `context` as Spotify loads them.
- Active (opt-in): turn on **Allow fetching extra metadata** under Preferences > **Local Server & Widget** > **Advanced**. Pre-resolves upcoming queue tracks, fetches active fields across requested scopes, and adds `poster`, `artist`, and `uploadedBy` to `canvas`. Turning it off clears active entries and keeps passive data.

`lyrics` is always passive-only and never fetched actively. Local files (`isLocal: true`) and ads are skipped. Check `health.capabilities.extraMetadata` before prompting a user to turn active fetching on.

## Field overview

| Field                       | Mode                     | Applies to                 | Client helper                                  |
| --------------------------- | ------------------------ | -------------------------- | ---------------------------------------------- |
| [`colors`](#colors)         | Passive + active         | Tracks, episodes, chapters | `getTrackMeta(state)?.colors`                  |
| [`widescreen`](#widescreen) | Passive + active         | Tracks, episodes, chapters | `getTrackMeta(state)?.widescreen`              |
| [`canvas`](#canvas)         | Passive + active         | Tracks                     | `getCanvasMeta(state)` / `getCanvasUrl(state)` |
| [`audio`](#audio)           | Active                   | Tracks                     | `getTrackMeta(state)?.audio`                   |
| [`stats`](#stats)           | Active                   | Tracks                     | `getTrackMeta(state)?.stats`                   |
| [`genres`](#genres)         | Active                   | Tracks                     | `getTrackMeta(state)?.genres`                  |
| [`catalog`](#catalog)       | Active                   | Tracks                     | `getTrackMeta(state)?.catalog`                 |
| [`waveform`](#waveform)     | Active                   | Tracks                     | `getTrackMeta(state)?.waveform`                |
| [`beats`](#beats)           | Active                   | Tracks                     | `getTrackMeta(state)?.beats`                   |
| [`vocals`](#vocals)         | Active                   | Tracks                     | `getTrackMeta(state)?.vocals`                  |
| [`lyrics`](#lyrics)         | Passive only             | Tracks                     | `getTrackMeta(state)?.lyrics`                  |
| [`album`](#album)           | Active                   | Tracks                     | `getAlbumMeta(state)`                          |
| [`artist`](#artist)         | Active (visuals passive) | All track artists          | `getArtistMeta(state)` / `getArtistsMeta(state)` |
| [`context`](#context)       | Active (visuals passive) | Active `state.context`     | `getContextMeta(state)`                        |

All lookup helpers default to `state.current` (or `lookup.item` on a `SpotilocalLookupResponse`, and `state.context` for `getContextMeta`) when the second argument is omitted. Pass any item from `state.queue`, `state.previous`, or `state.transition` as the second argument to inspect other scoped items (use `state.queue[0] ?? null` when indexing into a possibly empty array so `undefined` does not fall back to `state.current`). Singular helpers (`getTrackMeta`, `getAlbumMeta`, `getArtistMeta`, `getCanvasMeta`, `getCanvasUrl`, and `getContextMeta`) also accept a matching entity object or URI; `getArtistsMeta` takes a track item. Every track/album/artist/canvas helper accepts either `SpotilocalState` or `SpotilocalLookupResponse`.

## Request syntax and scopes

```ts
import { createSpotilocalClient } from '@spotilocal/client'

// All 14 fields for the current item (HTTP/WS query: ?meta=all)
createSpotilocalClient({ meta: true })

// Specific fields with optional :scope suffixes (default scope is 'current')
createSpotilocalClient({
  meta: ['colors', 'audio', 'waveform:next', 'beats:next', 'lyrics', 'artist']
})

// Object map (true = 'current', false = omit) with server-binned waveforms
createSpotilocalClient({
  queue: 5,
  meta: { colors: 'queue', album: 'queue', waveform: 'queue', lyrics: true },
  waveformBins: 240
})
```

HTTP and WebSocket URLs use comma-separated specs, such as `?queue=5&meta=colors:queue,waveform:next,lyrics&waveformBins=240` or `?meta=all:next`.

| Scope     | Items sent to client                                                                          | Live WebSocket server lookahead                                                       |
| --------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `current` | `state.current` and both decks (`transition.from`, `transition.to`) during active transitions | Pre-warms `queue[0]` and upcoming `transition.to` at low priority.                    |
| `next`    | `current` plus `queue[0]` and upcoming `transition.to`                                        | Fetches `queue[0]` at high priority even if `queue` is `0`, and pre-warms `queue[1]`. |
| `queue`   | `next` plus visible items in `state.queue`                                                    | Pair with `queue: 1..20`. Pre-warms 2 tracks past the visible queue.                  |
| `all`     | `queue` plus visible items in `state.previous`                                                | Pair with `previous: 1..20`. Uses the same forward lookahead as `queue`.              |

Behavior notes:

- Playback state emits right away over WebSockets. Metadata arrives later via `metaPatch` updates while keeping unchanged object references identical (`===`).
- One-shot `GET /api/state?meta=...` calls do not run background lookahead. On a cold cache with active fetching on, the server waits up to 1.5 seconds before replying.
- Inside `state.meta`, an omitted (`undefined`) field means pending or active fetching is off; `null` means Spotify confirmed the field is unavailable.
- `getTrackMeta(state)?.audio` preserves `undefined` vs `null`. `getCanvasMeta`, `getAlbumMeta`, `getArtistMeta`, and `getContextMeta` return `null` in both cases (`getArtistsMeta` omits pending/`null` entries and returns `[]` when none are resolved).
- Setting `waveformBins` (`1..4096`) max-pools both `waveform` and `vocals` on the server. Without `waveformBins`, unbinned `waveform` and `vocals` over WebSocket are capped to the top 5 prioritized tracks.
- On `/api/state` and `?patches=false` WebSockets, `waveform`, `beats`, and `vocals` cap `queue` and `all` scopes to `next`.
- In JSON responses, binary arrays (`waveform`, `beats`, `vocals`) are Base64 strings. `@spotilocal/client`, `parseSpotilocalMessage`, and `decodeSpotilocalMeta` decode them into TypedArrays automatically.

---

## Track fields

The examples below use a sample track (`spotify:track:1a2b3c4d5e6f7g8h9i0j1k`, `"Midnight Signal"` by Nova Pulse) to show the exact shape returned for each field.

### `colors`

Passive + active · `state.meta.tracks[uri].colors` · `getTrackMeta(state, itemOrUri?)?.colors` · Tracks, episodes, chapters

```json
{
  "accent": "#38bdf8",
  "minContrast": {
    "background": "#1e3a5f",
    "backgroundTinted": "#172d4a",
    "text": "#f0f9ff",
    "textSubdued": "#bae6fd",
    "textAccent": "#7dd3fc"
  },
  "highContrast": {
    "background": "#0f2238",
    "backgroundTinted": "#142c47",
    "text": "#ffffff",
    "textSubdued": "#cbd5e1",
    "textAccent": "#38bdf8"
  },
  "higherContrast": {
    "background": "#081421",
    "backgroundTinted": "#0d1f33",
    "text": "#ffffff",
    "textSubdued": "#e2e8f0",
    "textAccent": "#7dd3fc"
  }
}
```

| Field                | Type                            | Description                                                                                                                    |
| -------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `accent`             | `string \| null`                | Primary vibrant album accent hex color (`#rrggbb` or `#rrggbbaa`).                                                             |
| `minContrast`        | `SpotilocalContrastSet \| null` | Subtle contrast color palette extracted from cover art.                                                                        |
| `highContrast`       | `SpotilocalContrastSet \| null` | Higher-contrast palette suited for dark UI cards.                                                                              |
| `higherContrast`     | `SpotilocalContrastSet \| null` | Maximum-contrast palette for small text or overlays.                                                                           |
| `*.background`       | `string`                        | Primary surface background hex color (`#rrggbb` or `#rrggbbaa`).                                                               |
| `*.backgroundTinted` | `string`                        | Tinted surface variant designed to composite over `background` (`#rrggbb` or `#rrggbbaa`).                                     |
| `*.text`             | `string`                        | Primary foreground text color paired with `background` (`#rrggbb` or `#rrggbbaa`).                                             |
| `*.textSubdued`      | `string`                        | Muted secondary text color paired with `background` (`#rrggbb` or `#rrggbbaa`).                                                |
| `*.textAccent`       | `string`                        | Contrast-adjusted accent text color paired with `background` (`#rrggbb` or `#rrggbbaa`; often `#ffffff` under `highContrast`). |

Color format and layering notes:

- Every color field across `accent` and `SpotilocalContrastSet` may be either 6-digit `#rrggbb` or 8-digit `#rrggbbaa` when Spotify supplies an alpha channel `< 255`.
- Each `SpotilocalContrastSet` follows Spotify's layered Encore model: `background` is the base surface, while `backgroundTinted`, `text`, `textSubdued`, and `textAccent` are designed to render **over `background`** (for example, `backgroundTinted` often uses low-alpha white/black like `#ffffff14` and `textSubdued` often uses translucent white/black like `#ffffffb3`). CSS and Canvas 2D composite `#rrggbbaa` natively; opaque-only targets (`THREE.Color`, LEDs) should alpha-composite translucent tokens over `background` (`fg * alpha + bg * (1 - alpha)`) rather than stripping the alpha byte (stripping `#ffffff14` turns a subtle tint into solid `#ffffff`).
- On live Spotify tracks, `colors.highContrast.textAccent` and `colors.higherContrast.textAccent` frequently resolve to plain `#ffffff` to meet contrast thresholds on dark backgrounds, while `colors.accent` holds the vibrant album hue.

### `widescreen`

Passive + active · `state.meta.tracks[uri].widescreen` · `getTrackMeta(state, itemOrUri?)?.widescreen` · Tracks, episodes, chapters

```json
{
  "images": {
    "small": "https://i.scdn.co/image/ab67616d00004851example0000000000000001",
    "medium": "https://i.scdn.co/image/ab67616d00001e02example0000000000000001",
    "large": "https://i.scdn.co/image/ab67616d0000b273example0000000000000001"
  },
  "colors": {
    "accent": "#38bdf8",
    "minContrast": {
      "background": "#1e3a5f",
      "backgroundTinted": "#172d4a",
      "text": "#f0f9ff",
      "textSubdued": "#bae6fd",
      "textAccent": "#7dd3fc"
    },
    "highContrast": null,
    "higherContrast": null
  }
}
```

| Field    | Type                         | Description                                                                                                                         |
| -------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `images` | `SpotilocalImages`           | 16:9 artwork URLs (`small`, `medium`, `large`; each `string \| null`). Pass directly to `getArtworkUrl(meta?.widescreen, 'large')`. |
| `colors` | `SpotilocalColorSet \| null` | Extracted color palettes for the 16:9 image (same shape as [`colors`](#colors)).                                                    |

### `canvas`

Passive + active · `state.meta.tracks[uri].canvas` · `getCanvasMeta(state)` / `getCanvasUrl(state)` · Tracks

```json
{
  "url": "https://canvaz.scdn.co/upload/artist/3c4d5e6f7g8h9i0j1k2l3m/video/example.mp4",
  "poster": "https://i.scdn.co/image/ab67616d0000b273exampleposter0000000001",
  "type": "video_looping",
  "artist": {
    "uri": "spotify:artist:3c4d5e6f7g8h9i0j1k2l3m",
    "name": "Nova Pulse",
    "avatar": "https://i.scdn.co/image/ab6761610000e5ebexampleavatar0000000001"
  },
  "uploadedBy": "novapulse"
}
```

| Field        | Type                                                   | Description                                                                    |
| ------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `url`        | `string`                                               | Looping vertical `.mp4` Canvas video URL.                                      |
| `poster`     | `string \| null`                                       | Largest available static poster image URL (active only; `null` when passive).  |
| `type`       | `'video' \| 'video_looping' \| 'video_looping_random'` | Playback loop mode reported by Spotify.                                        |
| `artist`     | `SpotilocalCanvasArtist \| null`                       | Credited artist (`{ uri, name, avatar }`, each `string \| null`; active only). |
| `uploadedBy` | `string \| null`                                       | Uploader identifier string (active only).                                      |

`getCanvasUrl(state, itemOrUri?)` returns `state.meta` first and falls back to passive `track.canvas`, even without `?meta=canvas`.

### `audio`

Active · `state.meta.tracks[uri].audio` · `getTrackMeta(state, itemOrUri?)?.audio` · Tracks

```json
{
  "bpm": 124.004,
  "key": "F#",
  "mode": "minor",
  "keyLabel": "F# Minor",
  "camelot": "11A",
  "camelotColor": "#57c4ad"
}
```

| Field          | Type                         | Description                                                          |
| -------------- | ---------------------------- | -------------------------------------------------------------------- |
| `bpm`          | `number \| null`             | Floating-point tempo in beats per minute.                            |
| `key`          | `string \| null`             | Musical root note (such as `"F#"` or `"A"`).                         |
| `mode`         | `'major' \| 'minor' \| null` | Musical scale mode.                                                  |
| `keyLabel`     | `string \| null`             | Human-readable combined key and mode (such as `"F# Minor"`).         |
| `camelot`      | `string \| null`             | Camelot wheel notation used in DJ harmonic mixing (such as `"11A"`). |
| `camelotColor` | `string \| null`             | Hex color mapped to the Camelot key.                                 |

### `stats`

Active · `state.meta.tracks[uri].stats` · `getTrackMeta(state, itemOrUri?)?.stats` · Tracks

```json
{
  "playCount": 14829310
}
```

| Field       | Type             | Description                                  |
| ----------- | ---------------- | -------------------------------------------- |
| `playCount` | `number \| null` | Lifetime Spotify stream count for the track. |

### `genres`

Active · `state.meta.tracks[uri].genres` · `getTrackMeta(state, itemOrUri?)?.genres` · Tracks

```json
[
  {
    "id": "synthwave",
    "name": "Synthwave",
    "weight": 0.9125,
    "uri": "spotify:genre:synthwave"
  },
  {
    "id": "electropop",
    "name": "Electropop",
    "weight": 0.483,
    "uri": null
  }
]
```

Sorted by `weight` descending.

| Field    | Type             | Description                                                                |
| -------- | ---------------- | -------------------------------------------------------------------------- |
| `id`     | `string`         | Spotify internal descriptor ID.                                            |
| `name`   | `string`         | Display genre or style name.                                               |
| `weight` | `number`         | Relevance score rounded to 4 decimal places (higher means stronger match). |
| `uri`    | `string \| null` | Optional Spotify genre or concept URI.                                     |

### `catalog`

Active · `state.meta.tracks[uri].catalog` · `getTrackMeta(state, itemOrUri?)?.catalog` · Tracks

```json
{
  "isrc": "USNPL2400182",
  "label": "Starlight Audio",
  "releaseDate": "2024-09-20",
  "releaseDatePrecision": "day",
  "popularity": 72,
  "discNumber": 1,
  "trackNumber": 4,
  "durationMs": 218400,
  "languages": ["en"],
  "canonicalUri": "spotify:track:1a2b3c4d5e6f7g8h9i0j1k",
  "originalTitle": "Midnight Signal",
  "versionTitle": "Extended Mix"
}
```

| Field                  | Type                                 | Description                                                                        |
| ---------------------- | ------------------------------------ | ---------------------------------------------------------------------------------- |
| `isrc`                 | `string \| null`                     | International Standard Recording Code.                                             |
| `label`                | `string \| null`                     | Record label name.                                                                 |
| `releaseDate`          | `string \| null`                     | Release date formatted as `YYYY`, `YYYY-MM`, or `YYYY-MM-DD`.                      |
| `releaseDatePrecision` | `'year' \| 'month' \| 'day' \| null` | Precision of `releaseDate`.                                                        |
| `popularity`           | `number \| null`                     | Spotify popularity index (`0` to `100`).                                           |
| `discNumber`           | `number \| null`                     | 1-based disc number.                                                               |
| `trackNumber`          | `number \| null`                     | 1-based track number on the disc.                                                  |
| `durationMs`           | `number \| null`                     | Full uncropped catalog track length in milliseconds.                               |
| `languages`            | `string[]`                           | ISO language codes (empty array when unreported).                                  |
| `canonicalUri`         | `string \| null`                     | Canonical track URI (differs from the played URI on relinked releases).            |
| `originalTitle`        | `string \| null`                     | Base track title without version qualifiers (when reported by Spotify).            |
| `versionTitle`         | `string \| null`                     | Version or edition qualifier (such as `"Remix"` or `"Radio Edit"`, when reported). |

### `waveform`

Active · `state.meta.tracks[uri].waveform` · `sampleWaveformAt`, `getWaveformWindow`, `downsampleWaveform` · Tracks

Decoded object (JSON responses send Base64 strings for the four arrays):

```ts
import type { SpotilocalWaveform } from '@spotilocal/client'

const waveform: SpotilocalWaveform = {
  sampleRate: 44100,
  sampleWindowSizeMs: 20,
  sampleCount: 10920,
  durationMs: 218400,
  peaks: new Uint8Array([18, 64, 142, 194 /* ... 10920 bytes total */]),
  lows: new Uint8Array([18, 64, 142, 180 /* ... */]),
  mids: new Uint8Array([9, 32, 95, 194 /* ... */]),
  highs: new Uint8Array([4, 12, 40, 88 /* ... */])
}
```

| Field                | Type         | Description                                                                                                               |
| -------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `sampleRate`         | `number`     | Source audio sample rate in Hz (typically `44100`). Informational only.                                                   |
| `sampleWindowSizeMs` | `number`     | Milliseconds per sample (`20` unbinned, or `durationMs / sampleCount` when binned).                                       |
| `sampleCount`        | `number`     | Length of each channel array (`<= waveformBins` when binned).                                                             |
| `durationMs`         | `number`     | Full uncropped duration covered by the waveform (`sampleCount * sampleWindowSizeMs`).                                     |
| `peaks`              | `Uint8Array` | Unsigned overall peak (`0..255`; wire: Base64 bytes). On unbinned and max-pooled data, `max(lows[i], mids[i], highs[i])`. |
| `lows`               | `Uint8Array` | Bass / low-frequency magnitude (`0..255`; wire: Base64 bytes).                                                            |
| `mids`               | `Uint8Array` | Mid-frequency magnitude (`0..255`; wire: Base64 bytes).                                                                   |
| `highs`              | `Uint8Array` | Treble / high-frequency magnitude (`0..255`; wire: Base64 bytes).                                                         |

Treat all four `Uint8Array` views as read-only. See [Waveforms Guide](waveforms.md) for SVG scrubbers, 60fps Canvas waveforms, and pooling options.

### `beats`

Active · `state.meta.tracks[uri].beats` · `getBeatStateAt`, `createBeatTracker` · Tracks

Decoded object (JSON responses send little-endian Base64 strings for `timesMs` and `barIndices`, and Base64 uint8 bytes for `beatInBar`):

```ts
import type { SpotilocalBeats } from '@spotilocal/client'

const beats: SpotilocalBeats = {
  beatsPerBar: 4,
  count: 451,
  timesMs: new Float32Array([240, 723.87, 1207.74, 1691.61, 2175.48 /* ... 451 beats */]),
  beatInBar: new Uint8Array([1, 2, 3, 4, 1 /* ... */]),
  barIndices: new Uint16Array([0, 0, 0, 0, 1 /* ... */])
}
```

| Field         | Type           | Description                                                                                 |
| ------------- | -------------- | ------------------------------------------------------------------------------------------- |
| `beatsPerBar` | `number`       | Beats per measure (typically `4`, or `3` for 3/4 time).                                     |
| `count`       | `number`       | Total number of beat entries in the arrays.                                                 |
| `timesMs`     | `Float32Array` | Timestamp of each beat in milliseconds (wire: Base64 little-endian float32).                |
| `beatInBar`   | `Uint8Array`   | 1-based beat position in the bar (`1` = downbeat; `0` when unassigned; wire: Base64 uint8). |
| `barIndices`  | `Uint16Array`  | 0-based bar index for each beat (wire: Base64 little-endian uint16).                        |

In render loops, pass `meta?.beats` and `frame.positionMs` to `getBeatStateAt` for continuous beat progress or `createBeatTracker().update(...)` for beat and downbeat triggers.

### `vocals`

Active · `state.meta.tracks[uri].vocals` · `sampleVocalsAt` · Tracks

Decoded object (JSON responses send a Base64 string for `activity`):

```ts
import type { SpotilocalVocals } from '@spotilocal/client'

const vocals: SpotilocalVocals = {
  sampleRate: 22050,
  sampleWindowSizeMs: 14.2857,
  sampleCount: 15288,
  durationMs: 218400,
  peak: 96,
  activity: new Uint8Array([0, 0, 12, 68, 96, 84 /* ... 15288 bytes total */])
}
```

| Field                | Type         | Description                                                                                                                  |
| -------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `sampleRate`         | `number`     | Source analysis sample rate in Hz (typically `22050`).                                                                       |
| `sampleWindowSizeMs` | `number`     | Milliseconds per sample (~`14.2857` ms unbinned, or `durationMs / sampleCount` when binned).                                 |
| `sampleCount`        | `number`     | Number of samples in `activity`.                                                                                             |
| `durationMs`         | `number`     | Total covered duration in milliseconds.                                                                                      |
| `peak`               | `number`     | Maximum value observed in `activity` (`0..100`).                                                                             |
| `activity`           | `Uint8Array` | Vocal intensity per sample (`0` = instrumental, `100` = strong vocals; wire: Base64 bytes). `sampleVocalsAt` maps to `0..1`. |

When `waveformBins` is set on the connection, the server max-pools `vocals` to the same bin count.

### `lyrics`

Passive only · `state.meta.tracks[uri].lyrics` · `getLyricLineAt` · Tracks

```json
{
  "syncType": "line",
  "language": "en",
  "isRtl": false,
  "provider": "Musixmatch",
  "isCapped": false,
  "lines": [
    { "startTimeMs": 14200, "words": "Static humming on the midnight line" },
    { "startTimeMs": 18050, "words": "City lights fade out behind" }
  ]
}
```

| Field      | Type                    | Description                                                                          |
| ---------- | ----------------------- | ------------------------------------------------------------------------------------ |
| `syncType` | `'line' \| 'unsynced'`  | `'line'` when timestamps are available, `'unsynced'` for plain lyrics.               |
| `language` | `string \| null`        | ISO language code.                                                                   |
| `isRtl`    | `boolean`               | `true` for right-to-left scripts.                                                    |
| `provider` | `string \| null`        | Lyrics provider name (such as `"Musixmatch"`).                                       |
| `isCapped` | `boolean`               | `true` when Spotify caps lyric access on the account (`lines` is empty when capped). |
| `lines`    | `SpotilocalLyricLine[]` | Ordered array of `{ startTimeMs: number \| null, words: string }`.                   |

Lyrics are included only when Spotify Web Player loads them during normal playback. `getLyricLineAt(lyrics, positionMs)` returns `null` for unsynced, capped, or empty lyrics, and before the first timestamp.

---

## Entity fields

### `album`

Active · `state.meta.albums[albumUri]` · `getAlbumMeta(state, albumOrTrackOrUri?)` · Tracks

```json
{
  "releaseType": "ALBUM",
  "releaseDate": "2024-09-20",
  "releaseDatePrecision": "day",
  "label": "Starlight Audio",
  "upc": "00810000012345",
  "copyrights": ["© 2024 Starlight Audio", "℗ 2024 Starlight Audio"],
  "trackCount": 11,
  "discCount": 1,
  "totalDurationMs": 2542000,
  "originalTitle": "Neon Horizons",
  "versionTitle": "Deluxe Edition"
}
```

| Field                  | Type                                 | Description                                                                               |
| ---------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------- |
| `releaseType`          | `string \| null`                     | Release category as reported by Spotify (such as `"ALBUM"`, `"SINGLE"`, `"COMPILATION"`). |
| `releaseDate`          | `string \| null`                     | Release date (`YYYY`, `YYYY-MM`, or `YYYY-MM-DD`).                                        |
| `releaseDatePrecision` | `'year' \| 'month' \| 'day' \| null` | Precision of `releaseDate`.                                                               |
| `label`                | `string \| null`                     | Record label name.                                                                        |
| `upc`                  | `string \| null`                     | UPC barcode (falls back to EAN when Spotify reports EAN).                                 |
| `copyrights`           | `string[]`                           | Copyright and phonographic credit lines.                                                  |
| `trackCount`           | `number \| null`                     | Total number of tracks on the release.                                                    |
| `discCount`            | `number \| null`                     | Total number of discs in the release.                                                     |
| `totalDurationMs`      | `number \| null`                     | Combined runtime of the album in milliseconds.                                            |
| `originalTitle`        | `string \| null`                     | Base album title without edition qualifiers (when reported by Spotify).                   |
| `versionTitle`         | `string \| null`                     | Edition or version qualifier (such as `"Deluxe Edition"`, when reported).                 |

### `artist`

Active (visuals passive) · `state.meta.artists[artistUri]` · `getArtistMeta(state, artistOrTrackOrUri?)` / `getArtistsMeta(state, item?)` · All artists on scoped tracks

```json
{
  "name": "Nova Pulse",
  "description": "Electronic producer based in Bristol.",
  "images": {
    "small": "https://i.scdn.co/image/ab6761610000f178example0000000000000002",
    "medium": "https://i.scdn.co/image/ab67616100005174example0000000000000002",
    "large": "https://i.scdn.co/image/ab6761610000e5ebexample0000000000000002"
  },
  "banner": {
    "images": {
      "small": "https://i.scdn.co/image/ab67618600001016examplebanner0000000002",
      "medium": "https://i.scdn.co/image/ab67618600001016examplebanner0000000002",
      "large": "https://i.scdn.co/image/ab67618600001016examplebanner0000000002"
    },
    "colors": {
      "accent": "#38bdf8",
      "minContrast": null,
      "highContrast": null,
      "higherContrast": null
    }
  },
  "colors": {
    "accent": "#38bdf8",
    "minContrast": null,
    "highContrast": null,
    "higherContrast": null
  },
  "followers": 284500,
  "monthlyListeners": 1420800,
  "isVerified": true,
  "aiPersona": null
}
```

| Field              | Type                              | Description                                                                                        |
| ------------------ | --------------------------------- | -------------------------------------------------------------------------------------------------- |
| `name`             | `string \| null`                  | Artist display name.                                                                               |
| `description`      | `string \| null`                  | Artist biography text.                                                                             |
| `images`           | `SpotilocalImages \| null`        | Square profile photo URLs (`small`, `medium`, `large`).                                            |
| `banner`           | `SpotilocalVisualAsset \| null`   | Widescreen header image (`images` and `colors`). Pass directly to `getArtworkUrl(artist?.banner)`. |
| `colors`           | `SpotilocalColorSet \| null`      | Extracted artist color palettes (same shape as [`colors`](#colors)).                               |
| `followers`        | `number \| null`                  | Total Spotify followers.                                                                           |
| `monthlyListeners` | `number \| null`                  | Monthly listener count.                                                                            |
| `isVerified`       | `boolean`                         | Whether Spotify marks the artist as verified.                                                      |
| `aiPersona`        | `'confirmed' \| 'likely' \| null` | Spotify AI-artist classification flag when present.                                                |

Spotilocal fetches every artist on scoped tracks. `getArtistMeta(state, track)` returns the primary artist (`track.artists[0]`; pass `track.artists[i]` or an artist URI for a specific artist), and `getArtistsMeta(state, track)` returns all resolved non-null artist metadata entries in track order (deduplicated by URI).

### `context`

Active (visuals passive) · `state.meta.contexts[contextUri]` · `getContextMeta(state, contextOrUri?)` · Active `state.context`

```json
{
  "type": "playlist",
  "name": "Late Night Synth Mix",
  "description": "Driving synthwave and electronic cuts.",
  "owner": {
    "name": "Nova Pulse",
    "uri": "spotify:user:novapulse"
  },
  "contributors": [
    {
      "name": "Alex",
      "uri": "spotify:user:alex_dj"
    }
  ],
  "images": {
    "small": "https://i.scdn.co/image/ab67706c0000da84example0000000000000003",
    "medium": "https://i.scdn.co/image/ab67706c0000da84example0000000000000003",
    "large": "https://i.scdn.co/image/ab67706c0000da84example0000000000000003"
  },
  "banner": null,
  "colors": {
    "accent": "#818cf8",
    "minContrast": null,
    "highContrast": null,
    "higherContrast": null
  },
  "followers": 19420,
  "trackCount": 48,
  "format": "editorial",
  "isMixed": true
}
```

| Field          | Type                                            | Description                                                                                         |
| -------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `type`         | `string \| null`                                | Context entity type reported by Spotify (such as `"playlist"`, `"album"`, `"artist"`).              |
| `name`         | `string \| null`                                | Playlist, album, artist, show, or audiobook title.                                                  |
| `description`  | `string \| null`                                | Context description text.                                                                           |
| `owner`        | `{ name: string, uri: string \| null } \| null` | Playlist owner or creator.                                                                          |
| `contributors` | `Array<{ name: string, uri: string \| null }>`  | Collaborative playlist contributors.                                                                |
| `images`       | `SpotilocalImages \| null`                      | Cover art URLs (`small`, `medium`, `large`).                                                        |
| `banner`       | `SpotilocalVisualAsset \| null`                 | Widescreen header banner (`images` and `colors`).                                                   |
| `colors`       | `SpotilocalColorSet \| null`                    | Extracted color palettes (same shape as [`colors`](#colors)).                                       |
| `followers`    | `number \| null`                                | Follower or save count.                                                                             |
| `trackCount`   | `number \| null`                                | Number of tracks or episodes in the context.                                                        |
| `format`       | `string \| null`                                | Spotify list format tag (such as `"editorial"` or `"personalized"`).                                |
| `isMixed`      | `boolean \| null`                               | `true` when Spotify Mix transitions are enabled on the playlist (`null` for non-playlist contexts). |

`context` always targets the active `state.context` and ignores scope suffixes.

- Supported: playlists (including legacy `spotify:user:...:playlist:...`), albums, artists, shows, audiobooks, stations, `spotify:genre:...`, and playlist-backed DJ.
- Unsupported (`null` when active fetching is on, omitted when off): `liked_songs`, `your_episodes`, `local_files`, `search`, `collection`, `track`, `episode`, `unknown`, `spotify:section:...`, and `spotify:dj:...`.

## Related docs

- [Local API Reference](api.md): HTTP/WebSocket endpoints, query parameters, commands, and search.
- [Waveforms Guide](waveforms.md): SVG scrubbers, 60fps Canvas waveforms, and performance tips.
- [`@spotilocal/client`](../packages/client/README.md): TypeScript client API and lookup helpers.
- [Examples](../examples/README.md): runnable OBS HTML overlays, React component, Node.js daemon, and Mix dual-deck script.
