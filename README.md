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

| Platform                        | Formats                               | Notes                                                                                                                                                                                                                                                    |
| ------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows (x64)                   | Installer (`.exe`), Portable (`.exe`) | Runs in the system tray. The installer supports in-app auto-updates and Run on startup.                                                                                                                                                                  |
| macOS (Apple Silicon and Intel) | `.dmg`, `.zip`                        | Runs in the menu bar without a Dock icon. Builds are currently unsigned: on first launch open the app, then approve it in **System Settings → Privacy & Security → Open Anyway** (or run `xattr -dr com.apple.quarantine /Applications/Spotilocal.app`). |
| Linux (x64)                     | `.AppImage`, `.deb`, `.rpm`           | Opens Preferences in a regular window alongside a system tray menu.                                                                                                                                                                                      |

On first launch, Spotilocal opens a Spotify login window. Once you sign in, that window hides and stays in the background.

## Output files

Click **Open output folder** in Preferences to jump straight to where files are written:

- Installed builds (Windows installer, macOS, Linux) write to an `Output` folder inside your app data directory (`%APPDATA%\Spotilocal\Output`, `~/Library/Application Support/Spotilocal/Output`, or `~/.config/Spotilocal/Output`).
- The Windows portable build writes directly next to the `.exe`.

| File                                      | Default | Contents                                                                                                                       |
| ----------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `Spotilocal.txt`                          | On      | Formatted using your template (default `{track} - {artist}`). Supports `{track}`, `{artist}`, `{album}`, and `\n` line breaks. |
| `Spotilocal_Track.txt`                    | On      | Current track, episode, or chapter title.                                                                                      |
| `Spotilocal_Artist.txt`                   | On      | Artist names for tracks, show name for podcasts, or audiobook title/authors for chapters.                                      |
| `Spotilocal_Album.txt`                    | On      | Album, show, or audiobook name.                                                                                                |
| `Spotilocal_Small.png`                    | Off     | 64px cover art.                                                                                                                |
| `Spotilocal_Medium.png`                   | On      | 300px cover art.                                                                                                               |
| `Spotilocal_Large.png`                    | Off     | 640px cover art.                                                                                                               |
| `Spotilocal.json`                         | Off     | Full playback state JSON (`schemaVersion: 2`).                                                                                 |
| `Spotilocal_History.json`, `.csv`, `.txt` | Off     | Listening history for played tracks (up to 50,000 entries). CSV columns: `Track`, `Artists`, `Album`, `Time`.                  |

> [!NOTE]
> Ads always clear the text files and swap cover art to a 1px transparent PNG. When **Empty files when paused** is enabled (default), Spotilocal does the same while playback is paused. `Spotilocal.json` and the track history files are never emptied on pause or ads.

> [!IMPORTANT]
> `Spotilocal_History.json` is the source file for track history. Deleting it while history is enabled will reset the `.csv` and `.txt` files on the next write. If `Spotilocal_History.json` is ever corrupted on disk, Spotilocal backs it up to a `.corrupt.<timestamp>.bak` file instead of overwriting intact `.csv` and `.txt` exports.

## Preferences

Open Preferences from the system tray (or menu bar on macOS). On Linux, Preferences opens in a normal window and can be shown or hidden from the tray menu.

### File output

| Setting                 | Default     | Behavior                                                                                                                                                                                                                |
| ----------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cover art               | On (Medium) | Master toggle plus independent size chips for Small (64px), Medium (300px), and Large (640px).                                                                                                                          |
| Text files              | On          | Writes `Spotilocal.txt`, `Spotilocal_Track.txt`, `Spotilocal_Artist.txt`, and `Spotilocal_Album.txt`. Includes a template editor with token buttons (`+Track`, `+Artist`, `+Album`, and line break) and a live preview. |
| Empty files when paused | On          | Blanks text files and swaps cover art to a transparent pixel when paused.                                                                                                                                               |
| JSON state              | Off         | Writes the live playback state object to `Spotilocal.json`.                                                                                                                                                             |
| Track history           | Off         | Records played tracks to `Spotilocal_History.{json,csv,txt}`.                                                                                                                                                           |
| Delete all history      | -           | Shown whenever history is enabled or history files exist on disk. Prompts for confirmation, then resets history files in place (or removes them if Track history is disabled) and clears cached recent tracks.          |
| Open output folder      | -           | Opens the output directory in your file manager.                                                                                                                                                                        |

### Local server and widget

| Setting         | Default | Behavior                                                          |
| --------------- | ------- | ----------------------------------------------------------------- |
| Enabled         | On      | Starts the loopback-only HTTP and WebSocket server (`127.0.0.1`). |
| Port            | `24872` | Port for the Web Widget, HTTP endpoints, and WebSocket server.    |
| Copy widget URL | -       | Copies `http://127.0.0.1:<port>/web-widget/` to your clipboard.   |

### Updates and app controls

Spotilocal checks GitHub Releases every 6 hours and includes a **Beta channel** toggle if you want pre-releases (beta builds stay on the beta channel until a stable release is available, after which you can toggle it off to switch back to stable). On the Windows installer build, updates download in the background and show a **Restart to update** button. On Windows portable, macOS, and Linux, clicking **Update available** opens the release page in your browser.

The footer also has **Run on startup** (packaged Windows installer and macOS `.app` builds), **Login / Logout**, and **Exit**.

## Web widget (OBS)

With **Local Server & Widget** enabled, click **Copy widget URL** in Preferences (defaults to `http://127.0.0.1:24872/web-widget/`) and add it as a Browser Source in OBS Studio. The widget hides itself automatically when playback pauses or an ad plays.

> [!NOTE]
> When adding the widget to OBS as a Browser Source, set the height to `288` and width to `2000+`, then scale it down in your scene to fit.

## Local server and API

When enabled, the local server binds to `127.0.0.1` on the configured port (default `24872`), rejects non-loopback `Host` headers and non-local browser WebSocket origins, and restricts `/api/state` and `/health` CORS headers to local and `file://` origins.

| Endpoint       | Protocol  | Description                                                                                                                                                                                                                         |
| -------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/web-widget/` | HTTP GET  | Built-in OBS browser source widget.                                                                                                                                                                                                 |
| `/api/state`   | HTTP GET  | Current `SpotilocalState` JSON snapshot (`schemaVersion: 2`). Supports opt-in query params: `?queue=5` (`true` → `5`, `0..20`, default `0`), `?previous=5` (alias `?history=5`, default `0`), `?curves=true` (Mix curves & effects, default `false`), `?transitions=false` (default `true`). |
| `/health`      | HTTP GET  | JSON status: `{ ok, version, schemaVersion, isLoggedIn, isPlaying }`.                                                                                                                                                               |
| `/`            | WebSocket | Live state stream. Sends an initial `{ "command": "state", "value": ... }` message, then shallow top-level `{ "command": "patch", "value": ... }` diffs. Accepts the same opt-in query params as `/api/state` plus `?patches=false` for full snapshots. |

### State overview

`/api/state`, `Spotilocal.json`, and the WebSocket stream all publish the same `SpotilocalState` schema (`schemaVersion: 2`):

- Playback state: `isPlaying`, `isShuffling`, `repeatMode` (`"off"`, `"track"`, `"context"`), `positionMs`, `durationMs`, `playbackSpeed`, and clock-drift-adjusted `lastUpdatedAt`.
- Current item (`current`): discriminated union on `type` (`"track"`, `"episode"`, `"chapter"`, `"ad"`, or `"unknown"`), including `isLocal` (decoded from `spotify:local:` URIs), `isExplicit`, multi-size `images`, and best-effort looping `canvas` video URLs (`.mp4`).
- Context and device: active `context` (`{ uri, name }`) and best-effort Spotify Connect `device` (`name`, `type`, normalized `volume` in `0..1`, `supportsVolume`).
- Queue and history: `queue` (up to 20 upcoming items, each with optional `transitionIn`) and `previous` (up to 20 recently played items, most-recent-first, persisted across restarts). Included in `Spotilocal.json`; opt-in on HTTP/WebSocket via `?queue=N` and `?previous=N`.
- Transitions (`transition`): upcoming or active Spotify Mix (including Mix Editor previews) and Crossfade transitions, with per-deck timing anchors (`fromTiming`, `toTiming`), handoff timestamps, and opt-in (`?curves=true`) Mix `curves` (`volume`, `eqLow`, `eqMid`, `eqHigh`, `filter`, `filterResonance`, `noise`) and `effects` (`echo`, `delay`, `reverb`, `roll`).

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

See [packages/client/README.md](packages/client/README.md) for the full client API, subpath exports, and helper reference, browse runnable recipes in [examples/](examples/README.md), or inspect [src/renderer/web-widget/src/useReadApplicationState.tsx](src/renderer/web-widget/src/useReadApplicationState.tsx) for how the built-in Web Widget connects.

## Development

### How it works

Spotilocal loads `open.spotify.com` in a hidden Electron window (using CastLabs Electron for Widevine CDM support) and observes the Spotify Web Player's Dealer WebSocket messages and fetch responses through a preload script. It does not make extra Spotify API requests on top of the default player. A connection watchdog monitors the session and recovers after system sleep, screen lock, or network drops.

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
