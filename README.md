[![GitHub release](https://img.shields.io/github/v/release/jmswrnr/spotilocal)](https://github.com/jmswrnr/spotilocal/releases/latest)
[![Download](https://img.shields.io/badge/Download-Windows_%7C_macOS_%7C_Linux-8aff80)](https://github.com/jmswrnr/spotilocal/releases/latest)
[![@spotilocal/client](https://img.shields.io/npm/v/%40spotilocal%2Fclient?label=%40spotilocal%2Fclient&logo=npm)](https://www.npmjs.com/package/@spotilocal/client)
[![Made by James Warner](https://img.shields.io/badge/Made_by_James_Warner-000000?logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIGhlaWdodD0iMjBweCIgdmlld0JveD0iMCAtOTYwIDk2MCA5NjAiIHdpZHRoPSIyMHB4IiBmaWxsPSIjZThlYWVkIj48cGF0aCBkPSJNNDgwLTQ4MHEtNjAgMC0xMDItNDJ0LTQyLTEwMnEwLTYwIDQyLTEwMnQxMDItNDJxNjAgMCAxMDIgNDJ0NDIgMTAycTAgNjAtNDIgMTAydC0xMDIgNDJaTTE5Mi0xOTJ2LTk2cTAtMjMgMTIuNS00My41VDIzOS0zNjZxNTUtMzIgMTE2LjUtNDlUNDgwLTQzMnE2MyAwIDEyNC41IDE3VDcyMS0zNjZxMjIgMTMgMzQuNSAzNHQxMi41IDQ0djk2SDE5MloiLz48L3N2Zz4%3D)](https://jmswrnr.com/)
[![Buy Me A Coffee](https://img.shields.io/badge/Buy_Me_A_Coffee-FFDD00?logo=buymeacoffee&logoColor=000)](https://buymeacoffee.com/jmswrnr)

# Spotilocal

A desktop app that exports live Spotify playback state, metadata, and cover art to local files, an OBS widget, and a local HTTP/WebSocket API. Inspired by [Snip](https://github.com/dlrudie/Snip), but much faster.

- ⚡ Instant updates for tracks, podcast episodes, audiobooks, and local files.
- 💻 Runs in the background on Windows, macOS, and Linux.
- 🪟 Built-in Web Widget ready for OBS Studio browser sources.
- ✏️ Customizable `Spotilocal.txt` format with a live preview in Preferences, plus cover art PNGs.
- 📜 Optional local listening history exported to JSON, CSV, and text.
- 🔗 Works with Spotify on any device; no local Spotify desktop app required.
- 🌉 Local HTTP and WebSocket API with an official TypeScript client ([`@spotilocal/client`](packages/client/README.md)) and browser API playground (`/debug/`).
- 🎚️ Provides upcoming queue, session recents, Spotify Connect devices, Canvas videos, and Mix/Crossfade transitions.
- 🎛️ Optional [extended metadata](docs/metadata.md): colors, BPM/key, 3-band waveforms, beat grids, vocals, and synced lyrics.
- 🎮 Optional [playback control](docs/api.md#post-apicommand) and [track search](docs/api.md#get-apisearch) over the local API.

## What people build with it

- OBS Studio overlays using the built-in browser source or text and image sources.
- Custom hardware displays, such as a [custom LED screen](https://jmswrnr.com/blog/streaming-a-canvas-to-leds).
- A local record of listening history, originally requested in [issue #2](https://github.com/jmswrnr/spotilocal/issues/2).

Video tutorial: [![YouTube](https://www.youtube.com/favicon.ico) Show Spotify Song Name in OBS Overlay 2024](https://www.youtube.com/watch?v=ac5xARXRBLI)

## Install

Download the latest build from [GitHub Releases](https://github.com/jmswrnr/spotilocal/releases/latest):

| Platform                        | Formats                               | Notes                                                                                    |
| ------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------- |
| Windows (x64)                   | Installer (`.exe`), Portable (`.exe`) | Runs in the system tray. The installer supports in-app auto-updates and Run on startup.  |
| macOS (Apple Silicon and Intel) | `.zip`                                | Unzip and move `Spotilocal.app` to Applications. Runs in the menu bar with no Dock icon. |
| Linux (x64)                     | `.AppImage`, `.deb`, `.rpm`           | Opens Preferences in a regular window alongside a system tray menu.                      |

macOS builds are currently unsigned. On first launch, open the app and approve it in **System Settings > Privacy & Security > Open Anyway**, or run:

```bash
xattr -dr com.apple.quarantine /Applications/Spotilocal.app
```

On first launch, Spotilocal opens a Spotify login window. After you sign in, that window hides in the background.

## Web widget (OBS)

Turn on **Local Server & Widget** in Preferences, click **Copy widget URL** (`http://127.0.0.1:24872/web-widget/`), and add it as a Browser Source in OBS Studio. The widget hides when playback pauses or an ad plays.

> [!NOTE]
> Set the OBS Browser Source height to `288` and width to `2000+`, then scale it down in your scene to fit.

## Output files

All file exports are off by default. Click **Open output folder** in Preferences to open the export directory:

- Windows installer: `%APPDATA%\Spotilocal\Output`
- macOS: `~/Library/Application Support/Spotilocal/Output`
- Linux: `~/.config/Spotilocal/Output`
- Windows portable: next to the `.exe`

| File                                | Contents                                                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `Spotilocal.txt`                    | Formatted from your template (default `{track} - {artist}`). Supports `{track}`, `{artist}`, `{album}`, and `\n`. |
| `Spotilocal_Track.txt`              | Current track, episode, or chapter title.                                                                         |
| `Spotilocal_Artist.txt`             | Track artists, podcast show name, or audiobook title/authors.                                                     |
| `Spotilocal_Album.txt`              | Album, show, or audiobook name.                                                                                   |
| `Spotilocal_Small.png`              | 64px cover art.                                                                                                   |
| `Spotilocal_Medium.png`             | 300px cover art.                                                                                                  |
| `Spotilocal_Large.png`              | 640px cover art.                                                                                                  |
| `Spotilocal_History.{json,csv,txt}` | Played track history (up to 50,000 entries). CSV columns: `Track`, `Artists`, `Album`, `Time`.                    |

> [!NOTE]
> Ads clear text files and replace cover art with a 1px transparent PNG. **Empty files when paused** (on by default) does the same while paused. Exports and history freeze during Mix Editor previews (`isTransitionPreview: true`). History files never clear on pause or ads.

> [!IMPORTANT]
> `Spotilocal_History.json` is the source of truth for history; deleting it while history is on resets `.csv` and `.txt` on the next write. If it is corrupted on disk, Spotilocal moves it to `.corrupt.<timestamp>.bak` and backs up intact `.csv` and `.txt` files.

## Preferences

Open Preferences from the system tray (menu bar on macOS). On Linux, Preferences opens in a window you can show or hide from the tray menu.

### File Output

| Setting                 | Default | Behavior                                                                                                                |
| ----------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------- |
| Cover art               | Off     | Master toggle (enables Medium 300px first) with size chips for Small, Medium, and Large.                                |
| Text files              | Off     | Writes `Spotilocal*.txt` with a template editor, token buttons (`+Track`, `+Artist`, `+Album`, `+↵`), and live preview. |
| Empty files when paused | On      | Blanks text files and cover art while paused.                                                                           |
| Track history           | Off     | Writes played tracks to `Spotilocal_History.{json,csv,txt}`.                                                            |
| Delete all history      | -       | Shown when history is on or history files exist. Prompts to confirm, then clears files and session recents.             |
| Open output folder      | -       | Opens the export folder in your file manager.                                                                           |

### Local Server & Widget

| Setting         | Default | Behavior                                                               |
| --------------- | ------- | ---------------------------------------------------------------------- |
| Enabled         | Off     | Starts the loopback-only (`127.0.0.1`) HTTP and WebSocket server.      |
| Port            | `24872` | Port for the widget, playground, HTTP endpoints, and WebSocket server. |
| Copy widget URL | -       | Copies `http://127.0.0.1:<port>/web-widget/` to the clipboard.         |

#### Advanced (collapsible)

When all three toggles below are off, Spotilocal makes zero extra Spotify requests and observes playback passively.

| Setting                       | Default | Behavior                                                                                                                                      |
| ----------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Allow fetching extra metadata | Off     | Pre-resolves upcoming queue tracks and fetches opt-in [`?meta=`](docs/metadata.md) data (audio, waveforms, beats, vocals, catalog, entities). |
| Allow playback control        | Off     | Enables [`POST /api/command`](docs/api.md#post-apicommand) (transport, queue edits, device transfer) and `?devices=true`.                     |
| Allow catalog search          | Off     | Enables [`GET /api/search`](docs/api.md#get-apisearch) for track search.                                                                      |
| API playground                | -       | Opens `http://127.0.0.1:<port>/debug/` in your browser to inspect live state and test commands.                                               |

### Updates and app controls

Spotilocal checks GitHub Releases every 6 hours and includes a **Beta channel** toggle for pre-releases. Beta builds stay on the beta channel until a stable release is published.

- Windows installer builds download updates in the background and show **Restart to update**.
- Windows portable, macOS, and Linux open the GitHub release page when you click **Update available**.
- The footer includes **Run on startup** (Windows installer and macOS `.app`), **Login / Logout**, and **Exit**.

## Local server and API

Build custom overlays, scripts, or integrations with the local server:

- [Local API Reference](docs/api.md): endpoints (`/health`, `/api/state`, `/api/command`, `/api/search`, WebSocket `/`), query parameters, sample payloads, origin rules, and error codes.
- [Extended Metadata Reference](docs/metadata.md): sample payloads and field descriptions for all 14 `?meta=` fields.
- [Waveforms Guide](docs/waveforms.md): SVG scrubbers, 60fps Canvas scrolling waveforms, and performance tips.
- [`@spotilocal/client`](packages/client/README.md): official zero-dependency TypeScript client (`npm install @spotilocal/client`), playback commands, search, and helpers.
- [Examples](examples/README.md): runnable OBS HTML overlays, React component, Node.js daemon, and Mix dual-deck script.
- [Built-in Web Widget](src/renderer/web-widget/src/useReadApplicationState.tsx): how Spotilocal's own OBS widget connects using `@spotilocal/client`.

## Development

### How it works

Spotilocal runs `open.spotify.com` in a background Electron window (CastLabs Electron with Widevine CDM) and reads Spotify Web Player WebSocket and fetch responses from a preload script. A connection watchdog recovers after sleep, screen lock, or network drops.

### Setup

Requires Node.js (CI builds on Node 24) and pnpm (`pnpm@10.27.0`).

Recommended editor setup: [VSCode](https://code.visualstudio.com/) with [ESLint](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint) and [Prettier](https://marketplace.visualstudio.com/items?itemName=esbenp.prettier-vscode).

```bash
pnpm install
pnpm run dev          # start app in development mode
pnpm run dev:debug    # start with Chrome DevTools Protocol on 127.0.0.1:9222
```

Run checks (`lint:check` is read-only; `lint` auto-fixes):

```bash
pnpm run test
pnpm run typecheck
pnpm run lint:check
```

### Building

```bash
pnpm run build:win
pnpm run build:mac
pnpm run build:linux  # builds .AppImage, .deb, and .rpm (.rpm requires the rpm CLI)
pnpm run build:client # builds only the @spotilocal/client package
```

## Disclaimer

Spotilocal is an independent open-source project, not affiliated with or endorsed by Spotify. It relies on Spotify Web Player internals that can change without notice, and is provided as-is under the [MIT License](LICENSE).

Enabling any toggle under **Local Server & Widget > Advanced** sends extra requests using your Spotify session. Use those options at your own risk.
