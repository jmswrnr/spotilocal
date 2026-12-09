# @spotilocal/client

Zero-dependency TypeScript types, pure playback and transition helpers, and a WebSocket/HTTP client for [Spotilocal](https://github.com/jmswrnr/spotilocal) (`schemaVersion: 2`).

## Install

```bash
npm install @spotilocal/client
# During the v1 beta:
npm install @spotilocal/client@beta
```

Requires Node.js 18+ or any modern browser.

## Quick start

```ts
import {
  createSpotilocalClient,
  createPlaybackFrameLoop,
  getArtworkUrl,
  getDisplaySubtitle
} from '@spotilocal/client'

const client = createSpotilocalClient({ port: 24872 })

// React to live state changes (current switches immediately at transition start)
client.subscribe((state) => {
  console.log(state.isPlaying, state.current?.name)
})

// 60fps requestAnimationFrame loop in browsers (sleeps at 0% CPU when paused).
// `frame.displayedItem` switches at the transition handoff point automatically.
// In Node.js, pass `{ intervalMs: 250 }` for periodic progress updates.
const loop = createPlaybackFrameLoop(client, (frame) => {
  const item = frame.displayedItem
  console.log(
    item?.name,
    getDisplaySubtitle(item),
    getArtworkUrl(item, 'large'),
    frame.progress,
    frame.mixWeights,
    frame.transitionPhase
  )
})

client.connect()
```

### Node.js (< 22)

On Node.js runtimes without a global `WebSocket`, pass `ws` through `options.WebSocket`:

```ts
import WebSocket from 'ws'
import { createSpotilocalClient } from '@spotilocal/client'

const client = createSpotilocalClient({ WebSocket })
client.connect()
```

## Subpath exports

| Entry point                  | Contents                                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------------------- |
| `@spotilocal/client`         | WebSocket client, HTTP fetchers, pure helpers, types, and constants.                     |
| `@spotilocal/client/helpers` | Pure stateless helpers only (tree-shakeable, `"sideEffects": false`).                    |
| `@spotilocal/client/types`   | TypeScript types and constants (`SPOTILOCAL_SCHEMA_VERSION`, `SPOTILOCAL_DEFAULT_PORT`). |

## WebSocket client

`createSpotilocalClient(options?)` connects to Spotilocal's local WebSocket server, merges incoming `patch` diffs into a complete `SpotilocalState`, validates `schemaVersion`, and reconnects with exponential backoff when the socket drops.

### Options

| Option                | Default                | Description                                                                               |
| --------------------- | ---------------------- | ----------------------------------------------------------------------------------------- |
| `url`                 | `ws://<host>:<port>`   | Full WebSocket URL. Overrides `host` and `port`.                                          |
| `host`                | `'127.0.0.1'`          | Hostname to connect to.                                                                   |
| `port`                | `24872`                | Port to connect to (`SPOTILOCAL_DEFAULT_PORT`).                                           |
| `WebSocket`           | `globalThis.WebSocket` | Custom WebSocket constructor (such as `ws` on Node 18/20).                                |
| `reconnect`           | `true`                 | Automatically reconnect on close.                                                         |
| `reconnectMinDelayMs` | `1000`                 | Initial reconnect delay in ms.                                                            |
| `reconnectMaxDelayMs` | `15000`                | Maximum reconnect delay in ms.                                                            |
| `onState`             | -                      | Initial state listener (like `subscribe()`, but without returning an unsubscribe handle). |
| `onStatusChange`      | -                      | Initial connection status listener (`'disconnected' \| 'connecting' \| 'connected'`).     |
| `onError`             | -                      | Initial error listener receiving a `SpotilocalClientError`.                               |

### Methods

- `connect()` opens the WebSocket connection (and enables auto-reconnect if configured).
- `disconnect()` closes the socket, cancels pending reconnect timers, and sets status to `'disconnected'`.
- `getState()` returns the latest `SpotilocalState`, or `null` before the first snapshot arrives.
- `getStatus()` returns `'disconnected'`, `'connecting'`, or `'connected'`.
- `subscribe(listener)` registers a state listener, replays the current state immediately if available, and returns an unsubscribe function.
- `onStatusChange(listener)` registers a status listener (does not replay the current status on registration; read `getStatus()` for the initial value) and returns an unsubscribe function.
- `onError(listener)` registers an error listener receiving `SpotilocalClientError` (with `code`: `'incompatible_version'`, `'invalid_message'`, `'socket_error'`, `'no_websocket'`, or `'http_error'`) and returns an unsubscribe function.

## HTTP fetchers

For one-off reads without keeping a WebSocket open:

```ts
import { fetchSpotilocalHealth, fetchSpotilocalState } from '@spotilocal/client'

const health = await fetchSpotilocalHealth({ port: 24872 })
const state = await fetchSpotilocalState({ port: 24872 })
```

Both accept `{ baseUrl?, host?, port?, fetch?, signal? }` and throw `SpotilocalClientError` with `code: 'http_error'` (and `.status`) on non-2xx responses. `fetchSpotilocalState` also throws `SpotilocalClientError` with `code: 'incompatible_version'` if the server returns a different `schemaVersion`.

## Helpers

All helpers can be imported from either `@spotilocal/client` or `@spotilocal/client/helpers`. Every helper is a pure stateless function except `createPlaybackFrameLoop`, which manages a browser `requestAnimationFrame` or timer loop.

### Playback and display

| Function                                             | Description                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getPositionMs(state, now?)`                         | Live playback position in ms, extrapolated from `lastUpdatedAt` and `playbackSpeed`, frozen when paused.                                                                                                                                                                                                                                                |
| `getProgress(state, now?)`                           | Normalized playback progress in `[0, 1]`.                                                                                                                                                                                                                                                                                                               |
| `createPlaybackFrameLoop(source, onFrame, options?)` | Drives `frame.progress`, `frame.displayedItem`, and transition animation frames; sleeps at 0% CPU when paused. Uses `requestAnimationFrame` in browsers, or `setTimeout` when `options.intervalMs` is set (without `intervalMs` in Node.js, emits once per state update). Accepts `options.switchAt` for `displayedItem`. Returns `{ wake(), stop() }`. |
| `getDisplayedItem(state, options?, now?)`            | Picks which item a single-card overlay should display during an active transition (`options.switchAt`: `'handoff'` default, `'start'`, `'end'`, or a `0..1` number). Evaluate inside a frame loop or timer so handoff updates on time.                                                                                                                  |
| `getArtworkUrl(source, preferredSize?)`              | Resolves the best artwork URL for a current item, queue/history item, or `SpotilocalImages` object, with item -> album/show/audiobook and size fallbacks.                                                                                                                                                                                               |
| `formatArtists(artists)`                             | Joins artist objects or strings with `', '`.                                                                                                                                                                                                                                                                                                            |
| `getDisplaySubtitle(item)`                           | Primary subtitle for any item type (artists for tracks, show name/publisher for episodes, audiobook/authors for chapters).                                                                                                                                                                                                                              |
| `getSpotifyUrl(uriOrItem)`                           | Converts a `spotify:<type>:<id>` or `spotify:user:<username>:playlist:<id>` URI (or object with `{ uri }`) into an `https://open.spotify.com/...` link, returning `null` for local files or ads.                                                                                                                                                        |

### Transitions and queue

| Function                                         | Description                                                                                                                                  |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `isTransitioning(state, now?)`                   | True while an active Mix or Crossfade transition is in progress.                                                                             |
| `getTransitionElapsedMs(state, now?)`            | Live elapsed ms for an active transition, or `null`.                                                                                         |
| `getTransitionProgress(state, now?)`             | Normalized `[0, 1]` progress for an active transition, or `null`.                                                                            |
| `getTransitionPhase(state, now?)`                | Returns `'idle'`, `'upcoming'`, `'incoming'` (before `handoffMs`), or `'outgoing'` (at/after `handoffMs`).                                   |
| `getTimeUntilTransitionMs(state, now?)`          | Milliseconds remaining until an `'upcoming'` transition starts, `0` while `'active'`, or `null`.                                             |
| `getTransitionDeckPositionMs(state, deck, now?)` | Live position in ms for `'from'` or `'to'` during an active transition.                                                                      |
| `getTransitionDeckProgress(state, deck, now?)`   | Normalized `[0, 1]` progress for `'from'` or `'to'` during an active transition.                                                             |
| `getTransitionMixWeights(state, now?)`           | Visual `{ from, to }` weights in `[0, 1]` using Spotify Mix volume curves when present, or a raised-cosine crossfade aligned to `handoffMs`. |
| `evaluateCurve(points, progress)`                | Samples a normalized `[0, 1]` polyline curve (`volume`, `eqLow`, `filter`) at a given progress value.                                        |
| `getQueueTimeline(state, options?)`              | Projects `current`, `transition`, and `queue` into an interleaved array of item and transition entries for setlist or Mix queue UIs.         |

### Low-level message parsing

If you manage your own WebSocket connection:

- `parseSpotilocalMessage(raw)` parses and validates a raw WebSocket payload into `{ ok: true, message }` or `{ ok: false, reason, message }`.
- `applySpotilocalPatch(state, patch)` applies a shallow top-level `SpotilocalPatchMessage['value']` onto an existing `SpotilocalState` while keeping object references for unchanged fields.

Spotilocal sends `{ command: 'state', value: SpotilocalState }` on connect and `{ command: 'patch', value: Partial<SpotilocalState> }` on subsequent updates. Connect with `?patches=false` if you prefer full `state` snapshots on every update.

## Examples

Complete examples live in the repository under [`examples/`](https://github.com/jmswrnr/spotilocal/tree/main/examples):

- **OBS Browser Source (`obs-overlay.html`)** — Single-file overlay with artwork, title/subtitle, 60fps progress bar, transition handoff, and auto-hide on pause/ad.
- **React (`react-overlay.tsx`)** — `useSpotilocal` hook with cleanup and a ref-driven 60fps progress bar (no 60fps React re-renders).
- **Mix / Crossfade dual-deck (`mix-dual-deck.ts`)** — Dual-deck weights, EQ/filter curves (`evaluateCurve`), and interleaved setlist (`getQueueTimeline`).
- **Node.js script (`node-daemon.mjs`)** — Health probe, WebSocket client, interval-based frame loop (`intervalMs`), error/status handling, and `SIGINT` cleanup.

## Best-effort fields

A few fields in `SpotilocalState` come from Spotify Web Player internals and may be `null` depending on the track, device, or Spotify changes: `current.canvas` (looping `.mp4` URL), `context.name`, `device`, `transition` (including `curves`), and `queue[i].transitionIn`.

## License

MIT
