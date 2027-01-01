import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'

// Pages has its own replay URL. Keep the embedded copy only in the standalone file.
const consoleHTML = readFileSync('dist/index.html', 'utf8')
const replayHTML = readFileSync('dist/replay.html', 'utf8')
const embedded = /<script type="application\/json" id="embedded-replay">([\s\S]*?)<\/script>/
const match = consoleHTML.match(embedded)
if (!match || JSON.parse(match[1]) !== replayHTML) throw Error('Replay build mismatch')
const indexHTML = consoleHTML.replace(embedded, '')
if (!indexHTML.includes('./replay.html')) throw Error('Missing relative replay link')

for (const page of [indexHTML, replayHTML]) {
  if (
    !page.includes("connect-src 'none'") ||
    !page.includes('Third-party software notices') ||
    /local-inspect|\/admin\/|\bfetch\(|sourceMappingURL=/.test(page)
  )
    throw Error('Expected a self-contained offline page with third-party notices')
}
const check = process.argv.includes('--check')
if (!check) mkdirSync('docs', { recursive: true })
for (const [file, content] of Object.entries({
  'docs/index.html': indexHTML,
  'docs/replay.html': replayHTML,
  'docs/.nojekyll': '',
})) {
  if (check) {
    if (!readFileSync(file).equals(Buffer.from(content))) {
      throw Error(file + ' differs from the current build. Run pnpm build:pages and commit the result.')
    }
  } else {
    writeFileSync(file, content)
  }
}
