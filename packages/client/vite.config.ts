import { resolve } from 'node:path'
import { defineConfig } from 'vite'

export default defineConfig({
  build: {
    outDir: resolve(import.meta.dirname, 'dist'),
    lib: {
      entry: {
        index: resolve(import.meta.dirname, 'src/index.ts'),
        helpers: resolve(import.meta.dirname, 'src/helpers.ts'),
        types: resolve(import.meta.dirname, 'src/types.ts')
      },
      formats: ['es', 'cjs'],
      fileName: (format, entryName) => `${entryName}.${format === 'es' ? 'js' : 'cjs'}`
    },
    sourcemap: true,
    emptyOutDir: true,
    target: 'es2022'
  }
})
