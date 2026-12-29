// Socket-level exercise. No .env, real destination, or stored keys are used.
import { createServer } from 'node:http'
import { randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { createGateway } from '../src/server.ts'
import { readConfig } from '../src/config.ts'
import { fixtureFrames, fixtureResponse } from '../src/replay.ts'
import { messageFrames, messageResponse } from '../src/message-fixtures.ts'

const host = '127.0.0.1'
const upstreamKey = randomUUID()
let count = 0,
  cancelled = 0
const upstream = createServer(async (req, res) => {
  const chunks: Buffer[] = []
  for await (const part of req) chunks.push(part)
  const body = JSON.parse(Buffer.concat(chunks).toString())
  const native = req.url === '/v1/messages'
  const valid = native
    ? req.headers['x-api-key'] === upstreamKey && req.headers['anthropic-version'] === '2023-06-01'
    : req.url === '/v1/chat/completions' && req.headers.authorization === 'Bearer ' + upstreamKey
  if (!valid || body.model !== 'synthetic') return void res.writeHead(403).end()
  count++
  if (!body.stream && body.messages[0].content === 'Reply with OK only.') {
    // Wait for the admin client's disconnect, independently of Fastify's internal injection.
    res.once('close', () => {
      cancelled++
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write('{')
    return
  }
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(native ? messageResponse('text') : fixtureResponse('text')))
    return
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const stream = native ? messageFrames('text') : fixtureFrames('text')
  if (body.messages[0].content === 'cancel') {
    res.once('close', () => {
      cancelled++
    })
    res.write(stream.slice(0, native ? 3 : 2).join(''))
    return
  }
  res.end(stream.join(''))
})
upstream.listen(0, host)
await once(upstream, 'listening')
try {
  const local = upstream.address()
  assert.ok(local && typeof local === 'object')
  for (const egress of ['chat', 'messages']) {
    const cfg = readConfig({
      SB_MODE: 'new-api',
      SB_EGRESS: egress,
      SB_GATEWAY_KEY: randomUUID(),
      SB_ADMIN_KEY: randomUUID(),
      SB_PORT: String(randomInt(17000, 21999)),
      SB_ADMIN_PORT: String(randomInt(22000, 26999)),
      SB_CONCURRENCY: '1',
      NEW_API_MODEL: 'synthetic',
      NEW_API_KEY: upstreamKey,
      NEW_API_ORIGIN: 'http://' + host + ':' + local.port,
    })
    const app = createGateway(cfg)
    try {
      const base = await app.gateway.listen({ host, port: cfg.port })
      const consoleBase = await app.admin.listen({ host, port: cfg.adminPort })
      const send = (native: boolean, stream: boolean, content = 'hello') =>
        fetch(base + (native ? '/v1/messages' : '/v1/chat/completions'), {
          method: 'POST',
          signal: AbortSignal.timeout(5000),
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            ...(native
              ? { 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01' }
              : { authorization: 'Bearer ' + cfg.key }),
          },
          body: JSON.stringify({
            model: cfg.models[0],
            stream,
            max_tokens: 64,
            messages: [{ role: 'user', content }],
          }),
        })
      for (const native of egress === 'chat' ? [false] : [true, false]) {
        const direction = (native ? 'messages' : 'chat') + ' → ' + egress
        for (const streaming of [false, true]) {
          const response = await send(native, streaming)
          assert.equal(response.status, 200)
          assert.ok(response.headers.has('x-trace-id'))
          const body = await response.text()
          assert.ok(!body.includes('synthetic') && body.includes(cfg.models[0]))
          if (!streaming) {
            const parsed = JSON.parse(body)
            assert.match(native ? parsed.content[0].text : parsed.choices[0].message.content, /20%/)
          } else {
            assert.match(body, /20%/)
            assert.equal(body.split(native ? 'event: message_stop' : 'data: [DONE]').length, 2)
            assert.ok(!body.includes('error'))
          }
        }
        const before = count,
          closed = cancelled
        const response = await send(native, true, 'cancel')
        assert.equal(response.status, 200)
        const reader = response.body!.getReader()
        assert.ok(!(await reader.read()).done)
        await reader.cancel()
        for (let i = 0; i < 100 && cancelled === closed; i++) await delay(20)
        assert.equal(cancelled, closed + 1)
        assert.equal(count, before + 1)
        const list = await fetch(consoleBase + '/admin/traces', {
          headers: { authorization: 'Bearer ' + cfg.adminKey },
        })
        const rows = (await list.json()) as { data: { id: string; outcome: string }[] }
        assert.equal(
          rows.data.find((row) => row.id === response.headers.get('x-trace-id'))?.outcome,
          'cancelled',
        )
        const next = await send(native, false)
        assert.equal(next.status, 200)
        await next.text()
        console.log('PASS', direction, 'JSON / SSE / cancellation / slot released')
      }
      const controller = new AbortController()
      const before = count,
        closed = cancelled
      const probe = fetch(consoleBase + '/admin/checks', {
        method: 'POST',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        headers: { authorization: 'Bearer ' + cfg.adminKey, 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'probe-' + egress, attempt: randomUUID(), confirm: true }),
      })
      const disconnectObserved = assert.rejects(probe, { name: 'AbortError' })
      for (let i = 0; i < 100 && count === before; i++) await delay(20)
      controller.abort()
      await disconnectObserved
      assert.equal(count, before + 1)
      for (let i = 0; i < 100 && cancelled === closed; i++) await delay(20)
      assert.equal(cancelled, closed + 1)
      const after = await send(false, false)
      assert.equal(after.status, 200)
      await after.text()
      console.log('PASS admin disconnect →', egress, 'upstream cancelled / slot released')
    } finally {
      await app.close()
    }
  }
  assert.equal(count, 16)
  assert.equal(cancelled, 5)
  console.log('PASS', count, 'local requests,', cancelled, 'observed cancellations')
} finally {
  upstream.close()
  upstream.closeAllConnections()
}
