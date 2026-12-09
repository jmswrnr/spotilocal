export interface SpotilocalElectronAPI {
  ipcRenderer: {
    send: (channel: string, ...args: unknown[]) => void
    on: <T = unknown>(channel: string, listener: (payload: T) => void) => () => void
  }
}

declare global {
  interface Window {
    electron: SpotilocalElectronAPI
  }
}
