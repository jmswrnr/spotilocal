# Working with Waveforms

Waveforms require **Allow fetching extra metadata** in Spotilocal Preferences and `meta: ['waveform']` (or `?meta=waveform`). The default `current` scope covers both decks during active Mix/Crossfade transitions and pre-warms `queue[0]`.

See [Extended Metadata Reference](metadata.md#waveform) for the exact `SpotilocalWaveform` field table.

## Key rules

1. Every byte is an unsigned magnitude in `0..255` (mirror above and below a centerline for a symmetric shape). Treat `peaks`, `lows`, `mids`, and `highs` as read-only since they are shared across snapshots and zero-copy views.
2. Convert timestamps using `sampleWindowSizeMs`: index `i` covers `[i * sampleWindowSizeMs, (i + 1) * sampleWindowSizeMs)`, so timestamp `t` maps to `Math.floor(t / waveform.sampleWindowSizeMs)`. `sampleRate` is informational only.
3. Compute playheads against `waveform.durationMs`, not `frame.progress`. During Mix/Crossfade transitions Spotify crops `frame.durationMs`, while `waveform.durationMs` keeps the full track length:

```ts
const wfDurationMs = waveform.durationMs || frame.durationMs
const wfProgress = wfDurationMs > 0 ? Math.min(1, Math.max(0, frame.positionMs / wfDurationMs)) : 0
```

4. Real Spotify tracks often peak below `200`, with `lows` strongest on most samples. Divide by `255` for relative loudness across tracks, or compute a per-track scale once per `waveform` reference so every track fills full height:

```ts
import type { SpotilocalWaveform } from '@spotilocal/client'

export function getPeakScale(wf: SpotilocalWaveform, minFloor = 64): number {
  let maxPeak = minFloor // floor keeps near-silent tracks from amplifying noise
  for (let i = 0; i < wf.sampleCount; i++) {
    if (wf.peaks[i] > maxPeak) maxPeak = wf.peaks[i]
  }
  return 1 / maxPeak
}
```

## Choosing channels

On unbinned and max-pooled waveforms, `peaks[i]` equals `Math.max(lows[i], mids[i], highs[i])`. With client-side `'mean'` or `'rms'` pooling, `peaks` is pooled independently from the unbinned envelope, so `peaks[b] >= Math.max(lows[b], mids[b], highs[b])`.

| Visual style                                   | Channels to read                                    | Notes                                                                                                                |
| ---------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Monochrome / scrubber                          | `peaks` only                                        | Fastest option; ignore `lows`, `mids`, and `highs`.                                                                  |
| Overlaid 3-band (Rekordbox style)              | `lows`, `mids`, `highs`                             | Draw back-to-front (`lows`, `mids`, `highs`) with one shared `peakScale` so treble transients show above bass.       |
| RGB frequency-colored (Pioneer / Serato style) | `peaks` for height, `lows`/`mids`/`highs` for color | Downsample full-res data with `downsampleWaveform(wf, bins, 'mean')` or `'rms'` (max-pooling washes colors to gray). |
| Stacked 3-band                                 | `lows`, `mids`, `highs`                             | Stack `lows + mids + highs` vertically, scaled by `max(lows[i] + mids[i] + highs[i])` or `255 * 3`.                  |

## Pattern 1: Overview scrubber (SVG single `<path>` + React ref)

For a full-track scrubber bar, set a fixed `waveformBins` (such as `200`). That sends ~1.2 KB per 3-minute track vs ~48 KB unbinned.

Build one SVG `<path>` per layer (never one `<rect>` per sample), dividing by `Math.max(1, wf.sampleCount)` so short tracks still span full width:

```ts
import type { SpotilocalWaveform } from '@spotilocal/client'

function buildWaveformPath(wf: SpotilocalWaveform, width: number, height: number): string {
  const count = Math.max(1, wf.sampleCount)
  const step = width / count
  const barWidth = Math.max(1, step * 0.72)
  const midY = height / 2
  const scale = getPeakScale(wf)
  const parts: string[] = []

  for (let i = 0; i < wf.sampleCount; i++) {
    const h = Math.max(1, wf.peaks[i] * scale * midY)
    const x = (i * step + (step - barWidth) / 2).toFixed(2)
    const top = (midY - h).toFixed(2)
    const barH = (h * 2).toFixed(2)
    parts.push(`M${x} ${top}h${barWidth.toFixed(2)}v${barH}h-${barWidth.toFixed(2)}Z`)
  }
  return parts.join('')
}
```

In React, memoize the path on `waveform` identity (Spotilocal preserves `===` across playback patches) and update only the `<clipPath>` rect via a ref at 60fps:

```tsx
import { useEffect, useId, useMemo, useRef } from 'react'
import type { SpotilocalClient, SpotilocalWaveform } from '@spotilocal/client'

const WIDTH = 360
const HEIGHT = 40

export function WaveformScrubber({
  client,
  waveform,
  accent = '#1ed760'
}: {
  client: SpotilocalClient
  waveform: SpotilocalWaveform | null | undefined
  accent?: string
}) {
  const clipId = useId()
  const clipRectRef = useRef<SVGRectElement>(null)
  const fallbackFillRef = useRef<HTMLDivElement>(null)

  const pathD = useMemo(
    () => (waveform ? buildWaveformPath(waveform, WIDTH, HEIGHT) : ''),
    [waveform]
  )

  useEffect(() => {
    return client.onFrame((frame) => {
      if (waveform && clipRectRef.current) {
        const wfDurationMs = waveform.durationMs || frame.durationMs
        const wfProgress =
          wfDurationMs > 0 ? Math.min(1, Math.max(0, frame.positionMs / wfDurationMs)) : 0
        clipRectRef.current.setAttribute('width', String(wfProgress * WIDTH))
      } else if (fallbackFillRef.current) {
        fallbackFillRef.current.style.transform = `scaleX(${frame.progress})`
      }
    })
  }, [client, waveform])

  if (!waveform) {
    return (
      <div style={{ width: WIDTH, height: 4, background: 'rgba(255,255,255,0.16)' }}>
        <div
          ref={fallbackFillRef}
          style={{
            height: '100%',
            background: accent,
            transformOrigin: 'left center',
            transform: 'scaleX(0)'
          }}
        />
      </div>
    )
  }

  return (
    <svg width={WIDTH} height={HEIGHT} viewBox={`0 0 ${WIDTH} ${HEIGHT}`}>
      <defs>
        <clipPath id={clipId}>
          <rect ref={clipRectRef} x={0} y={0} width={0} height={HEIGHT} />
        </clipPath>
      </defs>
      <path d={pathD} fill="rgba(255,255,255,0.24)" />
      <path d={pathD} fill={accent} clipPath={`url(#${clipId})`} />
    </svg>
  )
}
```

## Pattern 2: 60fps scrolling 3-band waveform (Canvas 2D + `beats`)

Omit `waveformBins` to receive full-resolution (~50 Hz) waveforms. `getWaveformWindow` returns zero-copy `Uint8Array.subarray` views in unnormalized `0..255`.

Position each sample from its timestamp (`startTimeMs + i * sampleWindowSizeMs`) so scrolling stays sub-sample smooth and lead-in or outro silence renders accurately:

```ts
import {
  createSpotilocalClient,
  getTrackMeta,
  getWaveformWindow,
  type SpotilocalBeats,
  type SpotilocalWaveform
} from '@spotilocal/client'

const WINDOW_MS = 8_000
const PLAYHEAD_ANCHOR = 0.5 // 0.5 = centered; 0.25 = left-aligned DJ cue view

function drawScrollingWaveform(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  waveform: SpotilocalWaveform,
  beats: SpotilocalBeats | null | undefined,
  positionMs: number,
  peakScale: number
) {
  ctx.clearRect(0, 0, width, height)

  const centerMs = positionMs + (0.5 - PLAYHEAD_ANCHOR) * WINDOW_MS
  const win = getWaveformWindow(waveform, centerMs, WINDOW_MS)
  if (!win) return

  if (beats) {
    for (let b = 0; b < beats.count; b++) {
      const t = beats.timesMs[b]
      if (t < win.windowStartMs) continue
      if (t > win.windowEndMs) break
      const x = ((t - win.windowStartMs) / WINDOW_MS) * width
      const isDownbeat = beats.beatInBar[b] === 1
      ctx.fillStyle = isDownbeat ? 'rgba(255,255,255,0.34)' : 'rgba(255,255,255,0.12)'
      ctx.fillRect(x, 0, isDownbeat ? 1.5 : 1, height)
    }
  }

  const midY = height / 2
  const maxHalfH = midY - 2
  const step = win.sampleWindowSizeMs
  const xLeft = ((win.startTimeMs - win.windowStartMs) / WINDOW_MS) * width
  const xRight =
    ((win.startTimeMs + win.sampleCount * step - win.windowStartMs) / WINDOW_MS) * width
  const layers: Array<[Uint8Array, Uint8Array, string]> = [
    [waveform.lows, win.lows, '#2653ff'],
    [waveform.mids, win.mids, '#b86f28'],
    [waveform.highs, win.highs, '#fff1d6']
  ]

  if (win.sampleCount > 0) {
    for (const [srcBand, band, color] of layers) {
      const totalSamples = Math.min(waveform.sampleCount, srcBand.length)
      const hLeft =
        win.startIndex > 0
          ? 0.5 * (srcBand[win.startIndex - 1] + band[0]) * peakScale * maxHalfH
          : 0
      const hRight =
        win.endIndex < totalSamples
          ? 0.5 * (band[win.sampleCount - 1] + srcBand[win.endIndex]) * peakScale * maxHalfH
          : 0

      ctx.fillStyle = color
      ctx.beginPath()
      ctx.moveTo(xLeft, midY - hLeft)
      for (let i = 0; i < win.sampleCount; i++) {
        const x = ((win.startTimeMs + (i + 0.5) * step - win.windowStartMs) / WINDOW_MS) * width
        ctx.lineTo(x, midY - band[i] * peakScale * maxHalfH)
      }
      ctx.lineTo(xRight, midY - hRight)
      ctx.lineTo(xRight, midY + hRight)
      for (let i = win.sampleCount - 1; i >= 0; i--) {
        const x = ((win.startTimeMs + (i + 0.5) * step - win.windowStartMs) / WINDOW_MS) * width
        ctx.lineTo(x, midY + band[i] * peakScale * maxHalfH)
      }
      ctx.lineTo(xLeft, midY + hLeft)
      ctx.closePath()
      ctx.fill()
    }
  }

  ctx.fillStyle = '#ffffff'
  ctx.fillRect(PLAYHEAD_ANCHOR * width - 1, 0, 2, height)
}

const canvas = document.querySelector<HTMLCanvasElement>('#scrollCanvas')!
const ctx = canvas.getContext('2d')!
const cssWidth = 456
const cssHeight = 64

// Resize canvas for devicePixelRatio on mount or ResizeObserver, outside onFrame.
const client = createSpotilocalClient({ meta: ['waveform', 'beats'] })
let cachedWf: SpotilocalWaveform | null = null
let cachedScale = 1 / 255

client.onFrame((frame, state) => {
  const meta = getTrackMeta(state, frame.item)
  const wf = meta?.waveform
  if (!wf) {
    ctx.clearRect(0, 0, cssWidth, cssHeight)
    return
  }
  if (wf !== cachedWf) {
    cachedWf = wf
    cachedScale = getPeakScale(wf)
  }
  drawScrollingWaveform(ctx, cssWidth, cssHeight, wf, meta?.beats, frame.positionMs, cachedScale)
})

client.connect()
```

See [`examples/waveform-overlay.html`](../examples/waveform-overlay.html) for a complete single-file OBS overlay combining both patterns.

## Pattern 3: Reactive meters and dual-deck Mix waveforms

`sampleWaveformAt(waveform, positionMs)` clamps the lookup and divides by `255`, returning `{ peak, low, mid, high, index }` in `[0, 1]` (or `null`):

```ts
const sample = sampleWaveformAt(meta?.waveform, frame.positionMs)
if (sample) {
  glowEl.style.opacity = String(0.25 + sample.low * 0.75)
}
```

During Mix or Crossfade transitions, read each deck's waveform separately using `fromPositionMs` and `toPositionMs` (not `fromProgress` or `toProgress`). Pair with `evaluateCurve` (see [`examples/mix-dual-deck.ts`](../examples/mix-dual-deck.ts)) to modulate heights by live Mix curves:

```ts
if (frame.transition) {
  const wfFrom = getTrackMeta(state, frame.transition.from)?.waveform
  const wfTo = getTrackMeta(state, frame.transition.to)?.waveform
  if (wfFrom) renderDeck('A', wfFrom, frame.transition.fromPositionMs)
  if (wfTo) renderDeck('B', wfTo, frame.transition.toPositionMs)
}
```

## Performance tips

- Set a fixed `waveformBins` (`120`, `240`, or `320`) for overview scrubbers or queued tracks. Never bind `waveformBins` to live `ResizeObserver` pixel widths; the server caches at most 4 binned variants per track.
- Omit `waveformBins` when you need `getWaveformWindow`, `sampleWaveformAt`, full-resolution `vocals`, or `'mean'` / `'rms'` client pooling. Without `waveformBins`, WebSockets cap unbinned `waveform` and `vocals` to the top 5 tracks.
- Remember that `waveformBins` downsamples both `waveform` and `vocals` on the same connection.
- Memoize SVG paths, downsampled copies, and per-track peak scales on `waveform` object identity so nothing recomputes at 60fps.
- On transparent OBS Browser Sources, set `isolation: isolate` on the card container if you use `mix-blend-mode` so blends do not punch through the transparent backdrop.
- Fall back to a plain `frame.progress` bar when `meta?.waveform` is `undefined` or `null`. Gate loading spinners on `item.type === 'track' && !item.isLocal`.

## Related docs

- [Extended Metadata Reference](metadata.md): sample payloads and field descriptions for all 14 `?meta=` fields.
- [Local API Reference](api.md): HTTP/WebSocket endpoints, query parameters, commands, and search.
- [`@spotilocal/client`](../packages/client/README.md): TypeScript client API and timeline helpers.
- [Examples](../examples/README.md): runnable OBS HTML overlays (including `waveform-overlay.html`), React component, Node.js daemon, and Mix dual-deck script.
