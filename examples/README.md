# `@spotilocal/client` Examples

Runnable and copy-pasteable recipes for rendering tracks, progress, and transitions with Spotilocal in OBS overlays, React apps, Node.js tools, and DJ/Mix visualizers.

Make sure Spotilocal is running with **Local Server & Widget** enabled (default port `24872`). For extended metadata (`meta`, audio timelines, beat tracking, and lyrics), see the [client metadata reference](../packages/client/README.md#metadata-fields) and enable **Allow fetching extra metadata** in Preferences for active fields.

| Example                                  | Use case                                                                                                                                             |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`obs-overlay.html`](obs-overlay.html)   | Single-file vanilla HTML/JS OBS Browser Source rendering tracks, a 60fps progress bar, and eased transitions (`frame.transition.progress`).          |
| [`react-overlay.tsx`](react-overlay.tsx) | React overlay component using `client.onFrame` with ref-driven 60fps progress and transition crossfades (zero 60fps React re-renders).               |
| [`node-daemon.mjs`](node-daemon.mjs)     | Node.js CLI/daemon script rendering live track progress and transitions with `client.onFrame(..., { intervalMs: 500 })` and clean `SIGINT` shutdown. |
| [`mix-dual-deck.ts`](mix-dual-deck.ts)   | Advanced DJ dual-deck controller sampling Spotify's raw Mix volume/EQ/filter curves (`evaluateCurve`) and reading upcoming queue transitions.        |

## Running the Node.js example from this repo

```bash
pnpm run build:client
node examples/node-daemon.mjs
```

## Using `obs-overlay.html` locally

After building the client (`pnpm run build:client`), add `examples/obs-overlay.html` as a **Local file** Browser Source in OBS Studio (e.g. `520 × 120`), or open it directly in a browser. Pass `?port=24872` if you changed Spotilocal's port.
