import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

const ALLOWED_SEND_CHANNELS = new Set([
  'set-user-settings',
  'get-state',
  'get-update',
  'quit',
  'logout',
  'login',
  'open-output-directory',
  'open-api-playground',
  'clear-history',
  'resize-settings',
  'hide-settings'
])

const ALLOWED_RECEIVE_CHANNELS = new Set(['state-update'])

// Pure Electron preload (no third-party require) so it works cleanly with
// both `contextIsolation: true` and `sandbox: true`.
const electronAPI = {
  ipcRenderer: {
    send: (channel: string, ...args: unknown[]) => {
      if (!ALLOWED_SEND_CHANNELS.has(channel)) {
        return
      }
      ipcRenderer.send(channel, ...args)
    },
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      if (!ALLOWED_RECEIVE_CHANNELS.has(channel)) {
        return () => undefined
      }
      // Never forward IpcRendererEvent across contextBridge (it carries event.sender).
      const wrapped = (_event: IpcRendererEvent, ...args: unknown[]) => listener(...args)
      ipcRenderer.on(channel, wrapped)
      return () => {
        ipcRenderer.removeListener(channel, wrapped)
      }
    }
  }
}

if (!process.contextIsolated) {
  throw new Error('Settings preload requires contextIsolation: true')
}

contextBridge.exposeInMainWorld('electron', electronAPI)
