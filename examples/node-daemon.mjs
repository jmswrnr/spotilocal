/**
 * Minimal Node.js CLI/daemon example (Node 22+ uses global WebSocket; on Node 18/20,
 * install `ws` and pass `{ WebSocket }` to `createSpotilocalClient`).
 *
 * Run from the repo root after building the client:
 *   pnpm run build:client && node examples/node-daemon.mjs
 */
import {
  createSpotilocalClient,
  fetchSpotilocalHealth,
  getDisplaySubtitle,
  getSpotifyUrl
} from '../packages/client/dist/index.js'

const port = Number(process.env.SPOTILOCAL_PORT) || 24872

const formatTime = (ms) => {
  const totalSec = Math.floor(ms / 1000)
  const mins = Math.floor(totalSec / 60)
  const secs = String(totalSec % 60).padStart(2, '0')
  return `${mins}:${secs}`
}

async function main() {
  try {
    const health = await fetchSpotilocalHealth({ port })
    console.log(
      `Connected to Spotilocal v${health.version} (schema v${health.schemaVersion}, loggedIn=${health.isLoggedIn})`
    )
  } catch (error) {
    console.warn(`Spotilocal not reachable on 127.0.0.1:${port} yet — will keep retrying.`, error)
  }

  const client = createSpotilocalClient({ port })

  client.onStatusChange((status) => {
    console.log(`\n[status] ${status}`)
  })

  client.onError((error) => {
    console.error(`[error:${error.code}] ${error.message}`)
  })

  let lastTrackKey = null

  function renderTrack(item, progress, frame) {
    const key = `${item.playbackId ?? item.uri ?? item.name}|${frame.isPlaying}`
    if (key !== lastTrackKey) {
      lastTrackKey = key
      const subtitle = getDisplaySubtitle(item)
      const link = getSpotifyUrl(item)
      console.log(
        `\n${frame.isPlaying ? '▶' : '⏸'} ${item.name}${subtitle ? ` — ${subtitle}` : ''}`
      )
      if (link) {
        console.log(`  ${link}`)
      }
    }
    if (frame.isPlaying && frame.durationMs > 0) {
      const pct = Math.round(progress * 100)
      process.stdout.write(
        `\r  ${formatTime(frame.positionMs)} / ${formatTime(frame.durationMs)} (${pct}%)\x1b[K`
      )
    }
  }

  function renderTransition(from, to, progress) {
    lastTrackKey = null
    const pct = Math.round(progress * 100)
    process.stdout.write(`\r  ⇄ ${from.name} -> ${to.name} (${pct}%)\x1b[K`)
  }

  // In Node.js, pass `intervalMs` for periodic progress updates (sleeps at 0% CPU when paused).
  const stop = client.onFrame(
    (frame) => {
      if (frame.transition) {
        renderTransition(frame.transition.from, frame.transition.to, frame.transition.progress)
      } else if (frame.item && frame.item.type !== 'ad') {
        renderTrack(frame.item, frame.progress, frame)
      }
    },
    { intervalMs: 500 }
  )

  client.connect()

  const shutdown = () => {
    console.log('\nShutting down...')
    stop()
    client.disconnect()
    process.exit(0)
  }

  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

void main()
