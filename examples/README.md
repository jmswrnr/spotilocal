# `@spotilocal/client` Examples

Runnable examples for OBS overlays, React components, Node.js scripts, and Mix visualizers.

Enable **Local Server & Widget** in Spotilocal Preferences (default port `24872`) before running these.

For `waveform-overlay.html` and other extended metadata examples, turn on **Allow fetching extra metadata** under **Advanced**.

| Example                                          | Use case                                                                                                                    |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| [`obs-overlay.html`](obs-overlay.html)           | Single-file OBS Browser Source with 60fps progress and eased transitions (`frame.transition.progress`).                     |
| [`waveform-overlay.html`](waveform-overlay.html) | Single-file OBS overlay with a 60fps scrolling 3-band Canvas waveform, beat gridlines, SVG scrubber, and progress fallback. |
| [`react-overlay.tsx`](react-overlay.tsx)         | React overlay component using `client.onFrame` with ref-driven 60fps updates (no 60fps React re-renders).                   |
| [`node-daemon.mjs`](node-daemon.mjs)             | Node.js CLI/daemon script using `client.onFrame(..., { intervalMs: 500 })` with clean `SIGINT` shutdown.                    |
| [`mix-dual-deck.ts`](mix-dual-deck.ts)           | Dual-deck DJ script sampling Spotify Mix volume, EQ, and filter curves with `evaluateCurve`.                                |

## Running the Node.js example

```bash
pnpm run build:client
node examples/node-daemon.mjs
```

## Using the HTML OBS overlays

1. Build the client package first (`pnpm run build:client`).
2. Add `examples/obs-overlay.html` (`520 x 120`) or `examples/waveform-overlay.html` (`520 x 240`) as a **Local file** Browser Source in OBS Studio.

To preview either HTML file in a desktop browser, serve the repo root over local HTTP (browsers block `<script type="module">` imports over `file://`):

```bash
python3 -m http.server 8000
# Open http://127.0.0.1:8000/examples/waveform-overlay.html
```

Optional query params:

- `?port=24872` (both HTML overlays): custom Spotilocal server port.
- `?windowMs=8000` (`waveform-overlay.html`): scrolling window length in ms.
- `?bins=152` (`waveform-overlay.html`): overview scrubber bin count.
- `?anchor=0.5` (`waveform-overlay.html`): playhead position (`0..1`).

## Related docs

- [`@spotilocal/client`](../packages/client/README.md): TypeScript client API and helpers.
- [Local API Reference](../docs/api.md): HTTP/WebSocket endpoints, commands, and search.
- [Extended Metadata Reference](../docs/metadata.md): sample payloads and field descriptions for all 14 `?meta=` fields.
- [Waveforms Guide](../docs/waveforms.md): SVG scrubbers, 60fps Canvas waveforms, and performance tips.
