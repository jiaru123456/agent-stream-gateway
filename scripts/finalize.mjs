import { readFileSync, writeFileSync, renameSync, rmdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const notices = ['react', 'react-dom', 'scheduler', 'lucide-react']
  .map((name) => {
    const manifest = require.resolve(name + '/package.json', {
      paths: [dirname(require.resolve('react-dom')), process.cwd()],
    })
    const license = readFileSync(join(dirname(manifest), 'LICENSE'), 'utf8')
    return name + '\n' + license
  })
  .join('\n\n')

function finalize(file, output, local = false, embedded = '') {
  const policy =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src " +
    (local ? "'self'" : "'none'") +
    "; base-uri 'none'; form-action 'none'"
  // Vite inlines the application in <head>. Leave CSS there, but let the
  // browser paint the static status before receiving the app and replay data.
  const html = readFileSync(file, 'utf8')
  const modules = html.match(/<script type="module"[^>]*>[\s\S]*?<\/script>/g)
  if (modules?.length !== 1 || !html.includes('</body>')) throw Error('Expected one bundled module')
  const [bundle] = modules
  const page = html
    .replace(bundle, '')
    .replace(/\n[ \t]+\r?\n/g, '\n')
    .replace('<head>', () => '<head>\n<meta http-equiv="Content-Security-Policy" content="' + policy + '">')
    .replace('</body>', () => embedded + bundle + '\n</body>')
  const root = page.indexOf('id="root"')
  const status = page.indexOf('role="status"')
  const payload = page.indexOf('<script')
  if (
    !page.includes('Content-Security-Policy') ||
    root < 0 ||
    status < root ||
    payload < status ||
    Buffer.byteLength(page.slice(0, payload)) > 32 * 1024
  )
    throw Error('Expected a small loading view before the inline payload')
  if (!local && page.includes('local-inspect'))
    throw Error('Offline bundle contains access to administration endpoints')
  writeFileSync(
    output,
    page + '\n<!-- Third-party software notices\n' + notices.replaceAll('-->', '-- >') + '\n-->\n',
  )
}
finalize('dist/index.html', 'dist/replay.html')
finalize('dist/local/index.html', 'dist/local/index.html', true)
const replay = JSON.stringify(readFileSync('dist/replay.html', 'utf8')).replaceAll('<', '\\u003c')
const embedded = '<script type="application/json" id="embedded-replay">' + replay + '</script>'
finalize('dist/offline/index.html', 'dist/offline/index.html', false, embedded)
renameSync('dist/offline/index.html', 'dist/index.html')
rmdirSync('dist/offline')
