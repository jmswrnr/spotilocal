import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const version = process.argv[2]
if (!version) {
  console.error('Usage: node scripts/sync-client-version.mjs <version>')
  process.exit(1)
}

const __dirname = dirname(fileURLToPath(import.meta.url))
const clientPkgPath = join(__dirname, '..', 'packages', 'client', 'package.json')
const raw = readFileSync(clientPkgPath, 'utf8')
const pkg = JSON.parse(raw)
pkg.version = version
writeFileSync(clientPkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
console.log(`Synced packages/client/package.json version -> ${version}`)
