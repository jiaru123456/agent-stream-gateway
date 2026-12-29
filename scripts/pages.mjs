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
mkdirSync('docs', { recursive: true })
writeFileSync('docs/index.html', indexHTML)
writeFileSync('docs/replay.html', replayHTML)
writeFileSync('docs/.nojekyll', '')
