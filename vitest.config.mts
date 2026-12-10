import { defineConfig } from 'vitest/config'
import { define, shared } from './electron.vite.config.mts'

export default defineConfig({
  test: {
    projects: [
      {
        ...shared,
        define: { ...define },
        test: {
          name: 'main',
          root: './src/main'
        }
      },
      {
        ...shared,
        define: { ...define },
        test: {
          name: 'preload',
          root: './src/preload',
          environment: 'node',
          globals: true
        }
      },
      {
        ...shared,
        define: { ...define },
        test: {
          name: 'renderer',
          root: './src/renderer',
          environment: 'node',
          globals: true
        }
      },
      {
        ...shared,
        define: { ...define },
        test: {
          name: 'shared',
          root: './src/shared'
        }
      },
      {
        ...shared,
        define: { ...define },
        test: {
          name: 'client',
          root: './packages/client'
        }
      }
    ]
  }
})
