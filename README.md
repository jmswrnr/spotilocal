[![GitHub release](https://img.shields.io/github/v/release/jmswrnr/spotilocal)](https://github.com/jmswrnr/spotilocal/releases/latest)
[![Download](https://img.shields.io/badge/Download-Windows_%7C_macOS_%7C_Linux-8aff80)](https://github.com/jmswrnr/spotilocal/releases/latest)
[![@spotilocal/client](https://img.shields.io/npm/v/%40spotilocal%2Fclient?label=%40spotilocal%2Fclient&logo=npm)](https://www.npmjs.com/package/@spotilocal/client)
[![Made by James Warner](https://img.shields.io/badge/Made_by_James_Warner-000000?logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIGhlaWdodD0iMjBweCIgdmlld0JveD0iMCAtOTYwIDk2MCA5NjAiIHdpZHRoPSIyMHB4IiBmaWxsPSIjZThlYWVkIj48cGF0aCBkPSJNNDgwLTQ4MHEtNjAgMC0xMDItNDJ0LTQyLTEwMnEwLTYwIDQyLTEwMnQxMDItNDJxNjAgMCAxMDIgNDJ0NDIgMTAycTAgNjAtNDIgMTAydC0xMDIgNDJaTTE5Mi0xOTJ2LTk2cTAtMjMgMTIuNS00My41VDIzOS0zNjZxNTUtMzIgMTE2LjUtNDlUNDgwLTQzMnE2MyAwIDEyNC41IDE3VDcyMS0zNjZxMjIgMTMgMzQuNSAzNHQxMi41IDQ0djk2SDE5MloiLz48L3N2Zz4%3D)](https://jmswrnr.com/)
[![Buy Me A Coffee](https://img.shields.io/badge/Buy_Me_A_Coffee-FFDD00?logo=buymeacoffee&logoColor=000)](https://buymeacoffee.com/jmswrnr)

# Spotilocal

A desktop app that exports your live Spotify playback state, track info, and cover art to local files, a built-in OBS widget, and a local WebSocket/HTTP API. Inspired by [Snip](https://github.com/dlrudie/Snip), but much faster.

- ⚡ Instant updates of tracks, podcast episodes, audiobooks, and local files.
- 💻 Runs in the background on Windows, macOS, and Linux.
- 🪟 Built-in Web Widget ready for OBS Studio browser sources.
- 🌉 Local WebSocket and HTTP API with an official TypeScript client ([@spotilocal/client](packages/client/README.md)).
- 🎚️ Exposes upcoming queue, recent plays, active Connect device, Canvas videos, and Mix/Crossfade transitions.
- ✏️ Customizable `Spotilocal.txt` format with a live preview in Preferences.
- 🔗 Works with Spotify on any device; no local Spotify desktop app required.
- 📜 Opt-in local track history exported to JSON, CSV, and text.

## Examples

Spotilocal gives you real-time Spotify state locally so you can wire it into streams, tools, or hardware:

- OBS Studio browser source or text/image sources for livestream overlays.
- Custom displays, such as a [custom LED screen](https://jmswrnr.com/blog/streaming-a-canvas-to-leds).
- A local record of your listening history, originally requested in [issue #2](https://github.com/jmswrnr/spotilocal/issues/2).

## Video tutorials

[![YouTube](https://www.youtube.com/favicon.ico) Show Spotify Song Name in OBS Overlay 2024](https://www.youtube.com/watch?v=ac5xARXRBLI)

## Install

Download the latest build for your platform from [GitHub Releases](https://github.com/jmswrnr/spotilocal/releases/latest):

| Platform                        | Formats                               | Notes                                                                                                                                                                                                                                                                                                     |
| ------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows (x64)                   | Installer (`.exe`), Portable (`.exe`) | Runs in the system tray. The installer supports in-app auto-updates and Run on startup.                                                                                                                                                                                                                   |
| macOS (Apple Silicon and Intel) | `.zip`                                | Unzip and move `Spotilocal.app` to Applications. Runs in the menu bar without a Dock icon. Builds are currently unsigned: on first launch open the app, then approve it in **System Settings → Privacy & Security → Open Anyway** (or run `xattr -dr com.apple.quarantine /Applications/Spotilocal.app`). |
| Linux (x64)                     | `.AppImage`, `.deb`, `.rpm`           | Opens Preferences in a regular window alongside a system tray menu.                                                                                                                                                                                                                                       |

On first launch, Spotilocal opens a Spotify login window. Once you sign in, that window hides and stays in the background.

## Output files

Click **Open output folder** in Preferences to jump straight to where files are written:

- Installed builds (Windows installer, macOS, Linux) write to an `Output` folder inside your app data directory (`%APPDATA%\Spotilocal\Output`, `~/Library/Application Support/Spotilocal/Output`, or `~/.config/Spotilocal/Output`).
- The Windows portable build writes directly next to the `.exe`.

| File                                      | Default | Contents                                                                                                                       |
| ----------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `Spotilocal.txt`                          | Off     | Formatted using your template (default `{track} - {artist}`). Supports `{track}`, `{artist}`, `{album}`, and `\n` line breaks. |
| `Spotilocal_Track.txt`                    | Off     | Current track, episode, or chapter title.                                                                                      |
| `Spotilocal_Artist.txt`                   | Off     | Artist names for tracks, show name for podcasts, or audiobook title/authors for chapters.                                      |
| `Spotilocal_Album.txt`                    | Off     | Album, show, or audiobook name.                                                                                                |
| `Spotilocal_Small.png`                    | Off     | 64px cover art.                                                                                                                |
| `Spotilocal_Medium.png`                   | Off     | 300px cover art.                                                                                                               |
| `Spotilocal_Large.png`                    | Off     | 640px cover art.                                                                                                               |
| `Spotilocal_History.json`, `.csv`, `.txt` | Off     | Listening history for played tracks (up to 50,000 entries). CSV columns: `Track`, `Artists`, `Album`, `Time`.                  |

> [!NOTE]
> Ads always clear the text files and swap cover art to a 1px transparent PNG. When **Empty files when paused** is enabled (default), Spotilocal does the same while playback is paused. Built-in file exports (`Spotilocal*.txt`, `Spotilocal_*.png`, and history files) also freeze while previewing a transition in Spotify's Mix Editor (`isTransitionPreview: true`). Track history files are never emptied on pause or ads.

> [!IMPORTANT]
> `Spotilocal_History.json` is the source file for track history. Deleting it while history is enabled will reset the `.csv` and `.txt` files on the next write. If `Spotilocal_History.json` is ever corrupted on disk, Spotilocal backs it up to a `.corrupt.<timestamp>.bak` file instead of overwriting intact `.csv` and `.txt` exports.

## Preferences

Open Preferences from the system tray (or menu bar on macOS). On Linux, Preferences opens in a normal window and can be shown or hidden from the tray menu.

### File output

| Setting                 | Default | Behavior                                                                                                                                                                                                                |
| ----------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cover art               | Off     | Master toggle (enables Medium 300px when first turned on) plus independent size chips for Small (64px), Medium (300px), and Large (640px).                                                                              |
| Text files              | Off     | Writes `Spotilocal.txt`, `Spotilocal_Track.txt`, `Spotilocal_Artist.txt`, and `Spotilocal_Album.txt`. Includes a template editor with token buttons (`+Track`, `+Artist`, `+Album`, and line break) and a live preview. |
| Empty files when paused | On      | Blanks text files and swaps cover art to a transparent pixel when paused.                                                                                                                                               |
| Track history           | Off     | Records played tracks to `Spotilocal_History.{json,csv,txt}`.                                                                                                                                                           |
| Delete all history      | -       | Shown whenever history is enabled or history files exist on disk. Prompts for confirmation, then resets history files in place (or removes them if Track history is disabled) and clears session recent tracks.         |
| Open output folder      | -       | Opens the output directory in your file manager.                                                                                                                                                                        |

### Local server and widget

| Setting                       | Default | Behavior                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Enabled                       | Off     | Starts the loopback-only HTTP and WebSocket server (`127.0.0.1`).                                                                                                                                                                                                                                                                                                                               |
| Port                          | `24872` | Port for the Web Widget, HTTP endpoints, and WebSocket server.                                                                                                                                                                                                                                                                                                                                  |
| Copy widget URL               | -       | Copies `http://127.0.0.1:<port>/web-widget/` to your clipboard.                                                                                                                                                                                                                                                                                                                                 |
| Allow fetching extra metadata | Off     | *(Under **Advanced**)* When enabled, allows Spotilocal to pre-resolve upcoming queue tracks (including relinked releases) and fetch opt-in extended metadata (BPM/key, 3-band waveforms, beat grids, vocals, Canvas, genres, catalog info, album/artist/context details) for local clients using `?meta=`. When all three opt-in active toggles are off, Spotilocal makes zero extra Spotify requests while still passively capturing colors, widescreen art, basic Canvas, and synced lyrics observed during normal playback. |
| Allow playback control        | Off     | *(Under **Advanced**)* When enabled, exposes `POST /api/command` on the local HTTP server to control playback (`play`, `resume`, `pause`, `toggle_play`, `skip_next`, `skip_prev`, `skip_to`, `seek`, `set_volume`, `set_shuffle`, `set_repeat`), transfer/target Spotify Connect devices (`transfer`, optional `deviceId`), manage the queue (`queue_add`, `queue_move`, `queue_remove`, `queue_clear`), and populate opt-in `state.devices` (`?devices=true`) using your Spotify session. |
| Allow catalogue search        | Off     | *(Under **Advanced**)* When enabled, exposes `GET /api/search?q=...` on the local HTTP server to search Spotify's track catalogue using your Spotify session. |
| API playground                | -       | *(Under **Advanced**)* Opens the built-in API playground and state inspector (`http://127.0.0.1:<port>/debug/`) in your browser. |

### Updates and app controls

Spotilocal checks GitHub Releases every 6 hours and includes a **Beta channel** toggle if you want pre-releases (beta builds stay on the beta channel until a stable release is available, after which you can toggle it off to switch back to stable). On the Windows installer build, updates download in the background and show a **Restart to update** button. On Windows portable, macOS, and Linux, clicking **Update available** opens the release page in your browser.

The footer also has **Run on startup** (packaged Windows installer and macOS `.app` builds), **Login / Logout**, and **Exit**.

## Web widget (OBS)

With **Local Server & Widget** enabled, click **Copy widget URL** in Preferences (defaults to `http://127.0.0.1:24872/web-widget/`) and add it as a Browser Source in OBS Studio. The widget hides itself automatically when playback pauses or an ad plays.

> [!NOTE]
> When adding the widget to OBS as a Browser Source, set the height to `288` and width to `2000+`, then scale it down in your scene to fit.

## Local server and API

When enabled, the local server binds to `127.0.0.1` on the configured port (default `24872`), rejects non-loopback `Host` headers and non-local browser WebSocket origins, and restricts `/api/state` and `/health` CORS headers to local and `file://` origins. Mutating playback control (`POST /api/command`) and search (`GET /api/search`) enforce stricter origin checks — allowing non-browser local clients (Node, Python, curl, Streamer.bot), `http(s)://localhost` / `127.0.0.1` / `[::1]`, and OBS Local file Browser Sources (`http://absolute`), while blocking `Origin: null` (`file://` pages and sandboxed iframes), cross-site browser probes, and remote websites.

| Endpoint       | Protocol  | Description                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/web-widget/` | HTTP GET  | Built-in OBS browser source widget.                                                                                                                                                                                                                                                                                                                                                          |
| `/debug/`      | HTTP GET  | Built-in API playground and live state/WebSocket inspector.                                                                                                                                                                                                                                                                                                                                  |
| `/api/state`   | HTTP GET  | Current `SpotilocalState` JSON snapshot (`schemaVersion: 3`). Supports opt-in query params: `?queue=5` (`true` → `5`, `0..20`, default `0`), `?previous=5` (alias `?history=5`, default `0`), `?curves=true` (Mix curves & effects, default `false`), `?transitions=false` (default `true`), `?devices=true` (online Spotify Connect devices, omitted by default; requires **Allow playback control**), `?meta=...` (extended metadata fields/scopes, omitted by default), and `?waveformBins=1..4096`. |
| `/api/command` | HTTP POST | Opt-in playback control, device transfer, and queue management (`Content-Type: application/json`, requires **Allow playback control**). Accepts `{ command, ... }` (`play`, `resume`, `pause`, `toggle_play`, `skip_next`, `skip_prev`, `skip_to`, `seek`, `set_volume`, `set_shuffle`, `set_repeat`, `transfer`, `queue_add`, `queue_move`, `queue_remove`, `queue_clear`) and returns `{ ok: true }`. Optional `deviceId` is supported on `play`, `resume`, `toggle_play`, and `set_volume`. |
| `/api/search`  | HTTP GET  | Opt-in track catalogue search (requires **Allow catalogue search**). Query params: `q` (required, 1..200 chars), `limit` (`1..50`, default `10`), `offset` (`0..1000`, default `0`). Returns `{ query, offset, limit, total, hasMore, items }`.                                                                                                                                                |
| `/health`      | HTTP GET  | JSON status: `{ ok, version, schemaVersion, isLoggedIn, isPlaying, capabilities: { extraMetadata, passiveLyrics, playbackControl, search } }`.                                                                                                                                                                                                                                               |
| `/`            | WebSocket | Read-only live state stream. Sends an initial `{ "command": "state", "value": ... }` message, then shallow top-level `{ "command": "patch", "value": ... }` diffs (including lossless `metaPatch` with `remove` when `?meta=` is enabled). Accepts the same opt-in query params as `/api/state` plus `?patches=false` for full snapshots.                                                    |

### State overview

`/api/state` and the WebSocket stream publish the same `SpotilocalState` schema (`schemaVersion: 3`):

- Playback state: `isPlaying`, `isTransitionPreview`, `shuffleMode` (`"off"`, `"on"`, `"smart"`), `repeatMode` (`"off"`, `"track"`, `"context"`), `positionMs`, `durationMs`, `playbackSpeed` (`0` when paused), and clock-drift-adjusted `lastUpdatedAt`.
- Current item (`current`): discriminated union on `type` (`"track"`, `"episode"`, `"chapter"`, `"ad"`, or `"unknown"`), including `durationMs`, `uid`, `source` (`"context"`, `"queue"`, `"autoplay"`, `"unknown"`), `playbackId`, `isLocal` (decoded from `spotify:local:` URIs), `isExplicit`, multi-size `images`, and passive looping `canvas` video URLs (`.mp4`).
- Context and devices: active `context` (`{ type, uri, name, isAutoplay }`), active Spotify Connect `device` (`name`, `type`, normalized `volume` in `0..1`, `supportsVolume`, or `null` when idle), and opt-in `devices` (`?devices=true`, gated on **Allow playback control** — omitted when not requested, `[]` when disabled, excludes Spotilocal's hidden background player; each entry adds `{ id, isActive, isRestricted }` and stays populated with `isActive: false` even when `device` is `null`).
- Queue and session recents: `queue` (up to 20 upcoming items, each with `uid`, `source`, `durationMs`, and optional `transitionIn`) and `previous` (up to 20 recently played items from the current session with `playbackId` and `playedAt`, most-recent-first, kept in memory only). Opt-in on HTTP/WebSocket via `?queue=N` and `?previous=N`.
- Transitions (`transition`): upcoming or active Spotify Mix (including Mix Editor previews) and Crossfade transitions, with per-deck timing anchors (`fromTiming`, `toTiming`), Mix cue alignment fields (`fromFadeDurationMs`, `toStartMs`, `toFadeDurationMs`), handoff timestamps, and opt-in (`?curves=true`) Mix `curves` (`volume`, `eqLow`, `eqMid`, `eqHigh`, `filter`, `filterResonance`, `noise`) and `effects` (`echo`, `delay`, `reverb`, `roll`).
- Extended metadata (`meta`, opt-in via `?meta=`): normalized buckets (`tracks`, `albums`, `artists`, `contexts`) delivering colors, widescreen art, Canvas metadata, BPM/key/Camelot audio attributes, play counts, genres, catalog info (ISRC, label, release date, popularity, languages), album details (release type, UPC, copyrights, track count), artist profiles (followers, monthly listeners, banners), context metadata (playlist owner, followers, mix state), 3-band waveforms, beat grids, vocal activity, and passive synced lyrics. Active fetching requires enabling **Allow fetching extra metadata** in Preferences. See the [extended metadata field reference](packages/client/README.md#metadata-fields) for every field, scope, and helper.

## TypeScript client

If you are building a custom overlay, widget, or integration, install `@spotilocal/client` instead of parsing WebSocket messages by hand:

```bash
npm install @spotilocal/client
```

```ts
import { createSpotilocalClient, getArtworkUrl, getDisplaySubtitle } from '@spotilocal/client'

const client = createSpotilocalClient()

// 60fps requestAnimationFrame loop in browsers (or pass `{ intervalMs: 250 }` in Node.js).
// Sleeps at 0% CPU when paused or disconnected.
client.onFrame((frame) => {
  if (!frame.isPlaying) return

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

client.connect()
```

See [packages/client/README.md](packages/client/README.md) for the full client API, [extended metadata field reference](packages/client/README.md#metadata-fields), subpath exports, and helper reference, browse runnable recipes in [examples/](examples/README.md), or inspect [src/renderer/web-widget/src/useReadApplicationState.tsx](src/renderer/web-widget/src/useReadApplicationState.tsx) for how the built-in Web Widget connects.

## Development

### How it works

Spotilocal loads `open.spotify.com` in a hidden Electron window (using CastLabs Electron for Widevine CDM support) and observes the Spotify Web Player's Dealer WebSocket messages and fetch responses through a preload script. By default, it makes zero extra Spotify API requests on top of the player (only passively observing playback state, colors, widescreen art, Canvas, and lyrics). In Preferences, you can independently opt in to **Allow fetching extra metadata** (pre-resolving upcoming queue tracks and fetching requested extended metadata in memory), **Allow playback control** (sending Spotify Connect playback/device/queue commands via `POST /api/command` and exposing `state.devices`), and **Allow catalogue search** (querying Spotify track search via `GET /api/search`). A connection watchdog monitors the session and recovers after system sleep, screen lock, or network drops.

### Recommended IDE setup

- [VSCode](https://code.visualstudio.com/) + [ESLint](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint) + [Prettier](https://marketplace.visualstudio.com/items?itemName=esbenp.prettier-vscode)

### Project setup

Requires Node.js (CI builds on Node 24) and pnpm (`pnpm@10.27.0`).

Install dependencies:

```bash
pnpm install
```

Start the app in development mode:

```bash
pnpm run dev
```

To expose Chrome DevTools Protocol on `127.0.0.1:9222` while developing:

```bash
pnpm run dev:debug
```

Run tests, typechecks, and linting (`lint:check` is read-only; `lint` auto-fixes):

```bash
pnpm run test
pnpm run typecheck
pnpm run lint:check
```

### Building

Build desktop packages for your platform:

```bash
pnpm run build:win
pnpm run build:mac
pnpm run build:linux
```

`pnpm run build:linux` builds `.AppImage`, `.deb`, and `.rpm` targets (packaging `.rpm` requires the `rpm` CLI tool to be installed).

Build only the `@spotilocal/client` npm package:

```bash
pnpm run build:client
```

## Disclaimer

Spotilocal is an independent open-source project and is not affiliated with, endorsed by, or sponsored by Spotify. It relies on Spotify Web Player internals that may change at any time, and is provided as-is under the [MIT License](LICENSE). By default, Spotilocal only observes the web player passively without making extra requests; enabling **Allow fetching extra metadata**, **Allow playback control**, or **Allow catalogue search** sends additional requests using your Spotify session, so use those options at your own risk.
