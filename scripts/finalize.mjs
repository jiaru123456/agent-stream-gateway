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
  const page = readFileSync(file, 'utf8').replace(
    '<head>',
    () => '<head>\n<meta http-equiv="Content-Security-Policy" content="' + policy + '">' + embedded,
  )
  if (!page.includes('Content-Security-Policy') || !page.includes('id="root"'))
    throw Error('Unexpected HTML')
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
