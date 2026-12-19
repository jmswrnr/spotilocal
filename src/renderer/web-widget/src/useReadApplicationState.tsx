import {
  createSpotilocalClient,
  SPOTILOCAL_DEFAULT_PORT,
  type SpotilocalState
} from '@spotilocal/client'
import { create } from 'zustand'

export const resolveWebWidgetPort = (
  location: Pick<Location, 'search' | 'port' | 'protocol'>
): number => {
  const urlParams = new URLSearchParams(location.search)
  const rawPort =
    urlParams.get('__wsport') ||
    location.port ||
    (location.protocol === 'https:' ? '443' : location.protocol === 'http:' ? '80' : '')
  const parsedPort = Number(rawPort)
  return Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
    ? parsedPort
    : SPOTILOCAL_DEFAULT_PORT
}

const port = resolveWebWidgetPort(window.location)

export const useRemoteApplicationStore = create<SpotilocalState | null>(() => null)

const client = createSpotilocalClient({
  url: `ws://127.0.0.1:${port}`,
  onState: (state) => {
    useRemoteApplicationStore.setState(state)
  },
  onStatusChange: (status) => {
    if (status === 'disconnected') {
      useRemoteApplicationStore.setState(null)
    }
  },
  onError: (error) => {
    console.error('[spotilocal-widget]', error)
  }
})

client.connect()

window.addEventListener('pagehide', () => {
  client.disconnect()
})

window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    client.connect()
  }
})

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    client.disconnect()
  })
}
