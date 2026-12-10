# @spotilocal/client

Zero-dependency TypeScript client and pure playback helpers for [Spotilocal](https://github.com/jmswrnr/spotilocal) (`schemaVersion: 2`).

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
  const volFrom = evaluateCurve(curves?.volume?.from, progress)       // outgoing deck (Track A)
  const volTo = evaluateCurve(curves?.volume?.to, progress)           // incoming deck (Track B)
  const bassFrom = evaluateCurve(curves?.eqLow?.from, progress)       // 0..1 (0 = cut, 0.5 = neutral)
  const bassTo = evaluateCurve(curves?.eqLow?.to, progress)
  const reverbMix = evaluateCurve(effects?.reverb?.dryWet?.from, progress)
  const rollMs = evaluateCurve(effects?.roll?.timeMs?.from, progress) // beat-roll loop length in ms
}
```

> **Note:** In some Spotify Mix presets (like Blends), both `volume.from` and `volume.to` stay at `1` across the overlap while `eqLow` and `filter` carry the audible blend (`0` = cut, `0.5` = neutral in observed presets). Use `progress` (with your own easing) for guaranteed `0..1` crossfades, and layer raw curves/effects on top as desired. Spotify's Mix Editor preview mode also emits live Mix transitions (without recording into listening history or `previous`), so you can iterate on overlays directly inside the Mix Editor.

## The `frame` object

Returned by `client.onFrame`, `client.getFrame()`, and `getPlaybackFrame(state)`:

```ts
type SpotilocalPlaybackFrame = {
  now: number
  isPlaying: boolean
  item: SpotilocalCurrent | null // matches state.current by default (switchAt: 0)
  positionMs: number             // live ms for `item` (frozen when paused)
  durationMs: number             // total ms for `item` (0 if unknown)
  progress: number               // normalized 0..1 for `item`
  transition: {                  // non-null only while a transition is active
    kind: 'mix' | 'crossfade'
    from: SpotilocalCurrent
    to: SpotilocalCurrent
    progress: number             // linear 0..1 (`elapsedMs / durationMs`)
    elapsedMs: number
    durationMs: number
    handoffMs: number            // estimated musical handoff point in ms
    handoffProgress: number      // estimated handoff point in 0..1
    fromPositionMs: number
    fromProgress: number
    toPositionMs: number
    toProgress: number
    curves: SpotilocalTransitionCurves | null   // populated when `{ curves: true }`
    effects: SpotilocalTransitionEffects | null // populated when `{ curves: true }`
  } | null
}
```

## Helpers

All 9 helpers are pure, stateless functions exported from both `@spotilocal/client` and `@spotilocal/client/helpers`:

| Function                               | Description                                                                                                       |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `getPlaybackFrame(state, nowOrOpts?)`  | Computes a `SpotilocalPlaybackFrame` from any `SpotilocalState` (`now` ms or `{ switchAt?: 0..1, now?: number }`). |
| `getPositionMs(state, now?)`           | Extrapolates live playback position in ms for `state.current` (frozen when paused).                               |
| `getProgress(state, now?)`             | Normalized `[0, 1]` playback progress for `state.current`.                                                        |
| `evaluateCurve(points, progress)`      | Samples any Spotify Mix polyline (`curves` or `effects`) at `[0, 1]` progress (`null` if missing).                |
| `getArtworkUrl(source, size?)`         | Best cover art URL (`'large'` default, `'medium'`, `'small'`) with item → album/show/audiobook fallback.          |
| `getDisplaySubtitle(item)`             | Artists for tracks, show name for episodes, audiobook/authors for chapters.                                       |
| `getSpotifyUrl(uriOrItem)`             | Converts a Spotify URI or item to an `https://open.spotify.com/...` URL (`null` for local files and ads).         |
| `parseSpotilocalMessage(raw)`          | Validates a raw WebSocket payload into `{ ok: true, message }` or `{ ok: false, reason, message }`.               |
| `applySpotilocalPatch(state, patch)`   | Applies a shallow top-level `patch` onto `SpotilocalState`, preserving references for unchanged fields.           |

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
const state = await fetchSpotilocalState({ curves: true, queue: 5, previous: 5 })
```

Both accept `{ baseUrl?, host?, port?, fetch?, signal? }` and throw `SpotilocalClientError` on HTTP errors (`fetchSpotilocalState` also validates `schemaVersion` and accepts the opt-in `{ transitions?, curves?, queue?, previous? }` query options).

### Bring your own WebSocket (or `Spotilocal.json`)

Every export in `@spotilocal/client/helpers` works directly on raw `SpotilocalState` — no `createSpotilocalClient` required. Spotilocal sends `{ command: 'state', value: SpotilocalState }` on connect followed by `{ command: 'patch', value: Partial<SpotilocalState> }` diffs (pass `?patches=false` for full snapshots):

```ts
import {
  applySpotilocalPatch,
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

  state =
    parsed.message.command === 'state'
      ? parsed.message.value
      : state
        ? applySpotilocalPatch(state, parsed.message.value)
        : null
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

| Option                | Default                | Description                                                     |
| --------------------- | ---------------------- | --------------------------------------------------------------- |
| `port`                | `24872`                | Spotilocal local server port (`SPOTILOCAL_DEFAULT_PORT`).       |
| `host`                | `'127.0.0.1'`          | Hostname to connect to.                                                                      |
| `url`                 | `ws://<host>:<port>`   | Full WebSocket URL (overrides `host` and `port`).                                            |
| `transitions`         | `true`                 | Include Mix/Crossfade `transition` data (`false` strips `transition` and `transitionIn`).    |
| `curves`              | `false`                | Opt in to Spotify Mix `curves` and `effects` polylines on `transition`.                      |
| `queue`               | `0`                    | Opt in to upcoming `queue` items: `false`/`0` (off), `true` (`5` items), or `1..20`.         |
| `previous`            | `0`                    | Opt in to recently played `previous` items: `false`/`0` (off), `true` (`5` items), or `1..20`. |
| `WebSocket`           | `globalThis.WebSocket` | Custom WebSocket constructor (pass `ws` on Node.js 18 / 20).                                 |
| `reconnect`           | `true`                 | Reconnect automatically when the socket closes.                 |
| `reconnectMinDelayMs` | `1000`                 | Initial reconnect delay in ms.                                  |
| `reconnectMaxDelayMs` | `15000`                | Maximum reconnect delay in ms.                                  |
| `onState`             | -                      | Initial state listener.                                         |
| `onStatusChange`      | -                      | Initial connection status listener.                             |
| `onError`             | -                      | Initial `SpotilocalClientError` listener.                       |

**Methods:** `connect()`, `disconnect()`, `getState()`, `getFrame(nowOrOptions?)`, `getStatus()`, `subscribe(fn, options?)`, `onFrame(fn, options?)`, `onStatusChange(fn)`, `onError(fn)`.

On **Node.js 18 / 20** without a global `WebSocket`, install `ws` and pass `createSpotilocalClient({ WebSocket })`.

### Subpath exports

- `@spotilocal/client` — WebSocket client, HTTP fetchers, helpers, types, and constants.
- `@spotilocal/client/helpers` — All 9 pure, stateless helpers (`"sideEffects": false`).
- `@spotilocal/client/types` — TypeScript types and constants (`SPOTILOCAL_SCHEMA_VERSION`, `SPOTILOCAL_DEFAULT_PORT`).

## Examples

Runnable recipes live in [`examples/`](https://github.com/jmswrnr/spotilocal/tree/main/examples):

- **OBS Browser Source (`obs-overlay.html`)** — Single-file overlay rendering tracks, a 60fps progress bar, and eased transitions.
- **React (`react-overlay.tsx`)** — Ref-driven 60fps progress and transition crossfades with zero 60fps React re-renders.
- **Node.js CLI / daemon (`node-daemon.mjs`)** — Terminal now-playing and live transition display with `intervalMs` polling.
- **DJ / Mix dual-deck (`mix-dual-deck.ts`)** — Dual-deck controller sampling Spotify's raw Mix volume/EQ/filter curves (`evaluateCurve`) and upcoming queue transitions.

> **Best-effort fields:** `current.canvas`, `context.name`, `device`, `transition` (including `curves` and `effects`), and `queue[i].transitionIn` come from Spotify Web Player internals and may be `null`.

## License

MIT
