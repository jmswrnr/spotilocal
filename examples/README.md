# `@spotilocal/client` Examples

Runnable and copy-pasteable recipes for rendering tracks, progress, and transitions with Spotilocal in OBS overlays, React apps, Node.js tools, and DJ/Mix visualizers.

Make sure Spotilocal is running with **Local Server & Widget** enabled (default port `24872`). For extended metadata (`meta`, audio timelines, beat tracking, and lyrics), see the [client metadata reference](../packages/client/README.md#metadata-fields) and enable **Allow fetching extra metadata** in Preferences for active fields.

| Example                                          | Use case                                                                                                                                                                                                                                   |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`obs-overlay.html`](obs-overlay.html)           | Single-file vanilla HTML/JS OBS Browser Source rendering tracks, a 60fps progress bar, and eased transitions (`frame.transition.progress`).                                                                                                |
| [`waveform-overlay.html`](waveform-overlay.html) | Single-file OBS Browser Source combining a 60fps centered scrolling 3-band Canvas waveform (with optional beat gridlines) and a single-`<path>` SVG overview scrubber, with graceful progress-bar fallback when waveforms are unavailable. |
| [`react-overlay.tsx`](react-overlay.tsx)         | React overlay component using `client.onFrame` with ref-driven 60fps progress and transition crossfades (zero 60fps React re-renders).                                                                                                     |
| [`node-daemon.mjs`](node-daemon.mjs)             | Node.js CLI/daemon script rendering live track progress and transitions with `client.onFrame(..., { intervalMs: 500 })` and clean `SIGINT` shutdown.                                                                                       |
| [`mix-dual-deck.ts`](mix-dual-deck.ts)           | Advanced DJ dual-deck controller sampling Spotify's raw Mix volume/EQ/filter curves (`evaluateCurve`) and reading upcoming queue transitions.                                                                                              |

## Running the Node.js example from this repo

```bash
pnpm run build:client
node examples/node-daemon.mjs
```

## Using the HTML OBS overlays locally

After building the client (`pnpm run build:client`), add `examples/obs-overlay.html` (`520 × 120`) or `examples/waveform-overlay.html` (`520 × 240`) as a **Local file** Browser Source in OBS Studio. To preview them in a regular desktop browser, serve the repo root over a local HTTP server (for example `python3 -m http.server` and open `http://127.0.0.1:8000/examples/waveform-overlay.html`), since browsers block `<script type="module">` imports over `file://` CORS. Pass `?port=24872` if you changed Spotilocal's port. For `waveform-overlay.html`, enable **Allow fetching extra metadata** in Spotilocal Preferences (it falls back to a standard progress bar when waveforms are unavailable); optional query params include `?windowMs=8000`, `?bins=152`, and `?anchor=0.5`.
