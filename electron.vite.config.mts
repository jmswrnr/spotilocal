import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

const __dirname = dirname(fileURLToPath(import.meta.url))
const { version } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf-8')
) as { version: string }

if (process.env.CI) {
  // Monkey-patch process.stdout methods to prevent clearLine errors in CI
  // because of [vite:isolate-entries] plugin
  console.log('Monkey-patching process.stdout methods to prevent clearLine errors in CI')
  if (!process.stdout.clearLine) {
    process.stdout.clearLine = () => true
  }
  if (!process.stdout.cursorTo) {
    process.stdout.cursorTo = () => true
  }
  if (!process.stdout.moveCursor) {
    process.stdout.moveCursor = () => true
  }
}

const __PLAYER_HOSTNAME__ = 'open.spotify.com'
const __PLAYER_URL__ = `https://${__PLAYER_HOSTNAME__}/`
const __LOGIN_URL__ = `https://accounts.spotify.com/login?continue=${encodeURIComponent(
  __PLAYER_URL__
)}`
const __WEBSOCKET_HOSTNAME_PARTIAL__ = 'dealer.*\\.spotify\\.com'

export const define = {
  __VERSION__: JSON.stringify(version),
  __PLAYER_HOSTNAME__: JSON.stringify(__PLAYER_HOSTNAME__),
  __PLAYER_URL__: JSON.stringify(__PLAYER_URL__),
  __LOGIN_URL__: JSON.stringify(__LOGIN_URL__),
  __WEBSOCKET_HOSTNAME_PARTIAL__: JSON.stringify(__WEBSOCKET_HOSTNAME_PARTIAL__)
}

export const shared = {
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared'),
      '@spotilocal/client/helpers': resolve(__dirname, 'packages/client/src/helpers.ts'),
      '@spotilocal/client/types': resolve(__dirname, 'packages/client/src/types.ts'),
      '@spotilocal/client': resolve(__dirname, 'packages/client/src/index.ts')
    }
  }
}

export default defineConfig({
  main: {
    ...shared,
    define,
    build: {
      rollupOptions: {
        // electron-updater resolves app-update.yml at runtime and must not be
        // bundled — keep it external so it loads from the packaged node_modules.
        external: ['electron-updater']
      }
    }
  },
  preload: {
    ...shared,
    define,
    build: {
      rollupOptions: {
        input: {
          spotify: resolve(__dirname, 'src/preload/spotify/index.ts'),
          settings: resolve(__dirname, 'src/preload/settings/index.ts')
        }
      },
      isolatedEntries: true
    }
  },
  renderer: {
    ...shared,
    define,
    build: {
      rollupOptions: {
        input: {
          preferences: resolve(__dirname, 'src/renderer/preferences/index.html'),
          'web-widget': resolve(__dirname, 'src/renderer/web-widget/index.html'),
          debug: resolve(__dirname, 'src/renderer/debug/index.html')
        }
      },
      isolatedEntries: true
    },
    plugins: [react()]
  }
})
