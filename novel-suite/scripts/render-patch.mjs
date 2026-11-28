import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const [mode] = process.argv.slice(2)
if (mode !== 'source' && mode !== 'package') {
  throw new Error('Usage: node render-patch.mjs source|package')
}

const suite = new URL('../', import.meta.url)
const patch = readFileSync(new URL('cordis.template.yml', suite), 'utf8')
const manifest = JSON.parse(readFileSync(new URL('package.json', suite), 'utf8'))
const output = patch
  .replace(/'\.\/src\/([\w-]+)\.ts'/g, (_reference, module) => {
    const name = mode === 'package'
      ? manifest.name + '/' + module
      : fileURLToPath(new URL('src/' + module + '.ts', suite))
    return JSON.stringify(name)
  })
  .replace(/__NOVEL_PERSONA_(writer|auditor)__/g, (_reference, persona) =>
    JSON.stringify(readFileSync(new URL('personas/' + persona + '.md', suite), 'utf8').trim()))

process.stdout.write(output)
