import {
  createSpotilocalClient,
  SPOTILOCAL_DEFAULT_PORT,
  type SpotilocalState
} from '@spotilocal/client'
import { create } from 'zustand'

const urlParams = new URLSearchParams(window.location.search)
const rawPort =
  urlParams.get('__wsport') ||
  window.location.port ||
  (window.location.protocol === 'https:' ? '443' : '80')
const parsedPort = Number(rawPort)
const port =
  Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
    ? parsedPort
    : SPOTILOCAL_DEFAULT_PORT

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

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    client.disconnect()
  })
}
