# `@spotilocal/client` Examples

Runnable and copy-pasteable recipes for integrating Spotilocal into OBS overlays, React apps, DJ/Mix visuals, and Node.js tools.

Make sure Spotilocal is running with **Local Server & Widget** enabled (default port `24872`).

| Example                                  | Use case                                                                                                                                                  |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`obs-overlay.html`](obs-overlay.html)   | Single-file vanilla HTML/JS OBS Browser Source with cover art, 60fps progress bar, transition handoff (`frame.displayedItem`), and auto-hide on pause/ad. |
| [`react-overlay.tsx`](react-overlay.tsx) | React `useSpotilocal` hook with clean `disconnect()` teardown and a ref-driven 60fps progress bar (zero 60fps React re-renders).                          |
| [`mix-dual-deck.ts`](mix-dual-deck.ts)   | Spotify Mix & Crossfade dual-deck visual controller using `frame.mixWeights`, `evaluateCurve`, and `getQueueTimeline`.                                    |
| [`node-daemon.mjs`](node-daemon.mjs)     | Node.js CLI/daemon script using `fetchSpotilocalHealth`, `createSpotilocalClient`, `createPlaybackFrameLoop({ intervalMs })`, and `SIGINT` cleanup.       |

## Running the Node.js example from this repo

```bash
pnpm run build:client
node examples/node-daemon.mjs
```

## Using `obs-overlay.html` locally

After building the client (`pnpm run build:client`), add `examples/obs-overlay.html` as a **Local file** Browser Source in OBS Studio (e.g. `520 × 120`), or open it directly in a browser. Pass `?port=24872` if you changed Spotilocal's port.
