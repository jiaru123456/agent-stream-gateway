import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { ServerResponse } from 'node:http'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { parseProbeStream } from '../src/admin.ts'
import { readConfig } from '../src/config.ts'
import { messageResponse } from '../src/message-fixtures.ts'
import { createGateway } from '../src/server.ts'

function gate() {
  let open!: () => void
  const ready = new Promise<void>((resolve) => {
    open = resolve
  })
  return { ready, open }
}

function setup(t: TestContext, send: (signal: AbortSignal) => Promise<void>, concurrency = 1) {
  const cfg = readConfig({
    SB_MODE: 'new-api',
    SB_EGRESS: 'messages',
    SB_CONCURRENCY: String(concurrency),
    NEW_API_MODEL: 'synthetic',
    NEW_API_ORIGIN: 'https://example.invalid',
    NEW_API_KEY: randomUUID(),
    SB_GATEWAY_KEY: randomUUID(),
    SB_ADMIN_KEY: randomUUID(),
  })
  const outer: ServerResponse[] = []
  const signals: AbortSignal[] = []
  const app = createGateway(cfg, async (_url, { signal }) => {
    assert.ok(signal)
    signals.push(signal)
    await send(signal)
    signal.throwIfAborted()
    return Response.json(messageResponse('text'))
  })
  t.after(() => app.close())
  app.admin.addHook('onRequest', async (req, reply) => {
    if (req.url === '/admin/checks') outer.push(reply.raw)
  })
  const headers = { host: 'localhost', authorization: 'Bearer ' + cfg.adminKey }
  const probe = async (attempt = randomUUID(), id = 'probe-messages') =>
    app.admin.inject({
      url: '/admin/checks',
      method: 'POST',
      headers,
      payload: { id, attempt, confirm: true },
    })
  const traces = async () => (await app.admin.inject({ url: '/admin/traces', headers })).json().data
  return { app, probe, outer, signals, traces }
}

test(
  'closing the admin response cancels the upstream, releases capacity and consumes the confirmation',
  { timeout: 3000 },
  async (t) => {
    const started = gate()
    const { outer, signals, probe, traces } = setup(t, async (signal) => {
      if (signals.length === 1) {
        started.open()
        await once(signal, 'abort')
      }
    })
    const attempt = randomUUID()
    const pending = probe(attempt)
    await started.ready
    outer[0].emit('close')
    await assert.rejects(pending, { code: 'LIGHT_ECONNRESET' })
    assert.equal(signals[0].reason, 'cancelled')
    await setImmediate()
    const [trace] = await traces()
    assert.equal(trace.outcome, 'cancelled')
    assert.equal(trace.downstreamStatus, 499)
    assert.equal((await probe(attempt)).statusCode, 409)
    assert.equal((await probe()).json().ok, true)
    assert.equal(signals.length, 2)
  },
)

test('a probe that disconnected during internal routing never reaches its upstream', async (t) => {
  const { app, outer, signals, probe, traces } = setup(t, async () => {})
  app.gateway.addHook('preHandler', async () => {
    outer[0].emit('close')
  })
  await assert.rejects(probe(), { code: 'LIGHT_ECONNRESET' })
  await setImmediate()
  assert.equal(signals.length, 0)
  assert.equal((await traces())[0].outcome, 'cancelled')
})

test('concurrent probes do not share cancellation signals', { timeout: 3000 }, async (t) => {
  const first = gate(),
    second = gate(),
    finish = gate()
  const { outer, signals, probe } = setup(
    t,
    async () => {
      if (signals.length === 1) first.open()
      else second.open()
      await finish.ready
    },
    2,
  )
  const a = probe()
  await first.ready
  const b = probe(randomUUID(), 'probe-chat-to-messages')
  await second.ready
  outer[0].emit('close')
  finish.open()
  await assert.rejects(a, { code: 'LIGHT_ECONNRESET' })
  assert.equal(signals[0].reason, 'cancelled')
  assert.equal((await b).json().ok, true)
  assert.equal(signals[1].reason, 'finished')
})

test('probe checks distinguish missing, premature, duplicate and wrong protocol end markers', () => {
  const chatEnd = 'data: [DONE]\n\n'
  const nativeEnd = 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  const text = 'data: {"text":"[DONE]"}\n\n'
  const error = 'data: {"error":{"code":"incomplete_stream"}}\n\n'
  for (const native of [false, true]) {
    const end = native ? nativeEnd : chatEnd
    const other = native ? chatEnd : nativeEnd
    const absent = parseProbeStream(text + error, native)
    assert.equal(absent.done, false)
    assert.equal(absent.invalidTerminal, false)
    const valid = parseProbeStream((text + end).replaceAll('\n', '\r\n'), native)
    assert.equal(valid.done, true)
    assert.equal(valid.invalidTerminal, false)
    assert.equal(valid.frames.length, native ? 2 : 1)
    for (const invalid of [end + error, text + end + end, other, end.trimEnd()]) {
      const flags = parseProbeStream(invalid, native)
      assert.equal(flags.done, true)
      assert.equal(flags.invalidTerminal, true)
    }
  }
})
