import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const distDir = join(__dirname, '..', 'dist')

for (const entry of readdirSync(distDir)) {
  if (!entry.endsWith('.d.ts')) {
    continue
  }
  const source = readFileSync(join(distDir, entry), 'utf8')
  const cjsDts = source.replace(/(from\s+['"]\.\/[^'"]+)\.js(['"])/g, '$1.cjs$2')
  const target = entry.replace(/\.d\.ts$/, '.d.cts')
  writeFileSync(join(distDir, target), cjsDts, 'utf8')
}
