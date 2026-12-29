import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { createGateway } from '../src/server.ts'
import { readConfig, type Config } from '../src/config.ts'
import { scenarios, replay, fixtureRequest, fixtureResponse, fixtureFrames } from '../src/replay.ts'

const standalone = () => readConfig({})
function fakeRoute() {
  return readConfig({
    SB_MODE: 'new-api',
    SB_GATEWAY_KEY: randomUUID(),
    SB_ADMIN_KEY: randomUUID(),
    NEW_API_KEY: randomUUID(),
    NEW_API_MODEL: 'private-target',
    NEW_API_ORIGIN: 'https://models.example.invalid',
  })
}
function appFor(
  t: TestContext,
  cfg: Config = standalone(),
  send: Parameters<typeof createGateway>[1] = async () => {
    throw Error('unexpected fetch')
  },
) {
  const app = createGateway(cfg, send)
  t.after(() => app.close())
  const call = (payload: object, headers: Record<string, string> = {}) =>
    app.gateway.inject({
      url: '/v1/chat/completions',
      method: 'POST',
      payload,
      headers: { host: '127.0.0.1:8787', authorization: 'Bearer ' + cfg.key, ...headers },
    })
  const inspect = (key = cfg.adminKey) =>
    app.admin.inject({
      url: '/admin/traces',
      headers: {
        host: '127.0.0.1:8788',
        authorization: 'Bearer ' + key,
      },
    })
  return { call, inspect, app }
}
const rows = (s: string) =>
  s
    .split('\n')
    .filter((x) => x.startsWith('data: {'))
    .map((x) => JSON.parse(x.slice(6)))

test('only explicit local credentials and valid origins, no accidental live mode', async (t) => {
  assert.equal(readConfig({ NEW_API_KEY: 'unused' }).mode, 'mock')
  assert.throws(() => readConfig({ SB_MODE: 'new-api' }))
  assert.throws(() =>
    readConfig({
      SB_MODE: 'new-api',
      SB_GATEWAY_KEY: randomUUID(),
      SB_ADMIN_KEY: randomUUID(),
      NEW_API_MODEL: 'demo',
      NEW_API_KEY: 'unused',
      NEW_API_ORIGIN: 'http://example.invalid',
    }),
  )
  const { call, inspect, app } = appFor(t)
  const request = fixtureRequest('text')
  assert.equal((await call(request, { authorization: 'Bearer wrong' })).statusCode, 401)
  assert.equal((await call(request, { host: 'example.invalid' })).statusCode, 403)
  assert.equal((await call(request, { origin: 'https://example.invalid' })).statusCode, 403)
  assert.equal((await inspect('local-demo')).statusCode, 401)
  assert.equal(
    (
      await app.gateway.inject({
        url: '/admin/traces',
        headers: { host: 'localhost', authorization: 'Bearer local-demo' },
      })
    ).statusCode,
    404,
  )
  const models = await app.gateway.inject({
    url: '/v1/models',
    headers: { host: 'localhost', authorization: 'Bearer local-demo' },
  })
  assert.deepEqual(
    models.json().data.map((v: any) => v.id),
    [...scenarios.map((s) => 'demo-' + s.id), 'demo-bridge'],
  )
})

test('replay and HTTP agree on all four outcomes, including errors after HTTP 200', async (t) => {
  const { call, inspect } = appFor(t)
  for (const s of scenarios) {
    const a = await call(fixtureRequest(s.id))
    const b = await replay(s.id)
    assert.equal(a.statusCode, b.downstreamStatus)
    assert.equal(a.body.includes('[DONE]'), b.ok)
    const events = rows(a.body)
    const content = events.map((r) => r.choices?.[0]?.delta?.content ?? '').join('')
    assert.equal(content, b.text)
    const tools = events.flatMap((r) => r.choices?.[0]?.delta?.tool_calls ?? [])
    assert.deepEqual(
      tools.map((c) => c.function.arguments),
      b.calls.map((c) => c.arguments),
    )
    if (s.id === 'missing') {
      assert.equal(a.statusCode, 502)
      assert.equal(a.json().error.tool_index, 1)
      assert.ok(!a.body.includes('get_rides'))
    }
    if (s.id === 'broken') {
      assert.equal(a.statusCode, 200)
      assert.equal(events.at(-1).error.code, 'incomplete_stream')
    }
    const latest = (await inspect()).json().data[0]
    assert.equal(latest.id, a.headers['x-trace-id'])
    assert.equal(latest.outcome, b.code)
    assert.equal(latest.toolCount, b.calls.length)
  }
})

test('mock supports non-stream calls and a second turn with out-of-order results', async (t) => {
  const { call } = appFor(t)
  const req = { ...fixtureRequest('parallel'), stream: false }
  const initial = await call(req)
  const assistant = initial.json().choices[0].message
  assert.equal(assistant.tool_calls.length, 2)
  const history = [
    ...req.messages,
    assistant,
    { role: 'tool', tool_call_id: 'call_this', content: '12000' },
  ]
  assert.equal((await call({ ...req, messages: history })).statusCode, 400)
  const final = await call({
    ...req,
    messages: [...history, { role: 'tool', tool_call_id: 'call_last', content: '10000' }],
  })
  assert.ok(final.json().choices[0].message.content.includes('20%'))
})

test('New API adapter rewrites model and credentials; records omit body and upstream identity', async (t) => {
  const cfg = fakeRoute()
  const requests: { url: string; init: RequestInit }[] = []
  const { call, inspect } = appFor(t, cfg, async (url, init) => {
    requests.push({ url, init })
    return JSON.parse(String(init.body)).stream
      ? new Response(fixtureFrames('text', true).join(''), {
          headers: { 'content-type': 'text/event-stream;charset=utf-8' },
        })
      : Response.json(fixtureResponse('text'))
  })
  const marker = randomUUID()
  const input = { model: 'ride-lab', messages: [{ role: 'user', content: marker }] }
  const answer = await call(input, {
    cookie: 'ignored',
    'x-api-key': 'ignored',
    'x-request-id': 'untrusted',
  })
  assert.equal(answer.json().model, 'ride-lab')
  assert.notEqual(answer.headers['x-trace-id'], 'untrusted')
  const { url, init } = requests[0]
  assert.equal(url, 'https://models.example.invalid/v1/chat/completions')
  assert.equal(init.redirect, 'error')
  assert.equal(JSON.parse(String(init.body)).model, cfg.upstream!.model)
  assert.deepEqual(init.headers, {
    'content-type': 'application/json',
    authorization: 'Bearer ' + cfg.upstream!.key,
    accept: 'application/json',
  })
  const streamed = await call({ ...input, stream: true, stream_options: { include_usage: true } })
  assert.equal(rows(streamed.body).at(-1).usage.total_tokens, 44)
  const report = await inspect()
  assert.equal(report.json().data.length, 2)
  for (const value of [
    marker,
    cfg.key,
    cfg.adminKey,
    cfg.upstream!.key,
    cfg.upstream!.model,
    cfg.upstream!.url,
  ])
    assert.ok(!report.body.includes(value))
})

test('unroutable input fails locally and 429 is neither retried nor reflected', async (t) => {
  const cfg = fakeRoute()
  let count = 0
  const { call } = appFor(t, cfg, async () => {
    count++
    return new Response('do-not-reflect', { status: 429 })
  })
  const input = { ...fixtureRequest('text'), model: 'ride-lab' }
  for (const bad of [
    { model: 'unmapped' },
    { n: 2 },
    { url: 'https://unused.invalid' },
    { max_tokens: 2049 },
  ]) {
    assert.ok((await call({ ...input, ...bad })).statusCode >= 400)
  }
  assert.equal(count, 0)
  const failure = await call(input)
  assert.equal(failure.statusCode, 429)
  assert.equal(count, 1)
  assert.ok(!failure.body.includes('do-not-reflect'))
})

test('timeout aborts the only upstream attempt and releases concurrency', async (t) => {
  const cfg = { ...fakeRoute(), timeout: 50, maxInFlight: 1 }
  let aborted = 0
  const { call } = appFor(
    t,
    cfg,
    async (_url, init) =>
      new Promise<Response>((_, reject) => {
        init.signal!.addEventListener(
          'abort',
          () => {
            aborted++
            reject(new Error('closed'))
          },
          { once: true },
        )
      }),
  )
  const payload = { ...fixtureRequest('text'), model: 'ride-lab' }
  assert.equal((await call(payload)).statusCode, 504)
  assert.equal((await call(payload)).statusCode, 504)
  assert.equal(aborted, 2)
})
test('rate limit rejects excess local requests', async (t) => {
  const { call } = appFor(t, { ...standalone(), rpm: 1 })
  const payload = { ...fixtureRequest('text'), stream: false }
  assert.equal((await call(payload)).statusCode, 200)
  assert.equal((await call(payload)).statusCode, 429)
})
