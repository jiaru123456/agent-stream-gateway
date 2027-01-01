import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { createGateway } from '../src/server.ts'
import { readConfig } from '../src/config.ts'
import { fixtureRequest } from '../src/replay.ts'
import { messageResponse, messageFrames } from '../src/message-fixtures.ts'
import { chatToMessages } from '../src/messages.ts'
import { snapshot, check, exampleTraces } from '../src/console-offline.ts'
import type { Snapshot } from '../src/checks.ts'
import { createStore, type Trace } from '../src/store.ts'

function live() {
  return {
    SB_MODE: 'new-api',
    SB_EGRESS: 'messages',
    NEW_API_MODEL: 'provider-secret-model',
    NEW_API_KEY: randomUUID(),
    NEW_API_ORIGIN: 'https://example.invalid',
    SB_ADMIN_KEY: randomUUID(),
    SB_GATEWAY_KEY: randomUUID(),
  }
}
function setup(
  t: TestContext,
  env: NodeJS.ProcessEnv = {},
  sender: Parameters<typeof createGateway>[1] = async () => {
    throw Error('unexpected network')
  },
) {
  const cfg = readConfig(env)
  const app = createGateway(cfg, sender)
  t.after(() => app.close())
  const adminHeaders = { host: '127.0.0.1:8788', authorization: 'Bearer ' + cfg.adminKey }
  const inspect = async () => app.admin.inject({ url: '/admin/snapshot', headers: adminHeaders })
  const probe = (payload: object, origin = 'http://127.0.0.1:8788') =>
    app.admin.inject({
      method: 'POST',
      url: '/admin/checks',
      headers: { ...adminHeaders, origin },
      payload,
    })
  const send = (payload: object, native = true, headers: Record<string, string> = {}) =>
    app.gateway.inject({
      method: 'POST',
      url: native ? '/v1/messages' : '/v1/chat/completions',
      payload,
      headers: {
        host: '127.0.0.1:8787',
        ...(native
          ? { 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01' }
          : { authorization: 'Bearer ' + cfg.key }),
        ...headers,
      },
    })
  return { app, inspect, probe, send, cfg }
}
test('real traffic requires an explicit destination, isolated storage, and non-secret alias', () => {
  const env = live()
  assert.throws(() => readConfig({ ...env, NEW_API_ORIGIN: undefined }))
  assert.throws(() => readConfig({ ...env, SB_MODEL_ALIAS: env.NEW_API_KEY }))
  assert.throws(() => readConfig({ ...env, SB_EGRESS: 'unknown' }))
  assert.notEqual(
    readConfig({ ...env, SB_STORAGE: 'sqlite' }).database,
    readConfig({ SB_STORAGE: 'sqlite' }).database,
  )
})

test('offline and local checks agree, including intercepted failures', async (t) => {
  const { inspect, probe } = setup(t)
  const initial: Snapshot = (await inspect()).json()
  const seed = exampleTraces()
  assert.equal(seed.length, 32)
  assert.deepEqual(snapshot().traces, [])
  assert.deepEqual(initial.traces, [])
  assert.deepEqual(initial.checks, snapshot().checks)
  assert.equal(initial.checks.length, 6)
  for (const { id } of initial.checks) {
    const local = (await probe({ id })).json()
    const offline = await check(id)
    assert.equal(local.ok, true, id + ' local')
    assert.equal(offline.ok, true, id + ' offline')
    assert.equal(local.outcome, offline.outcome)
    const recent = (await inspect()).json().traces[0]
    assert.equal(local.traceId, recent.id)
    const replayed = snapshot().traces[0]
    assert.equal(recent.path, replayed.path)
    assert.deepEqual(
      [replayed.inputTokens, replayed.outputTokens],
      [recent.inputTokens, recent.outputTokens],
      id,
    )
    if (id === 'missing') {
      assert.deepEqual([replayed.inputTokens, replayed.outputTokens], [20, 24])
      assert.equal(replayed.toolCount, 0)
    }
    if (id === 'broken')
      assert.deepEqual([replayed.inputTokens, replayed.outputTokens], [undefined, undefined])
    if (id === 'bridge') {
      assert.equal(recent.toolCount, 2)
      assert.equal(recent.inputTokens, 22)
      assert.equal(recent.outputTokens, 42)
      assert.ok(recent.firstMs <= recent.durationMs)
    }
  }
  const measured = snapshot().traces
  assert.equal(measured.length, 6)
  assert.ok(measured.every((t) => !seed.some((item) => item.id === t.id)))
  assert.deepEqual(exampleTraces(), seed)
})

test('only the trusted settlement fixture disables incompatible admin probes', async (t) => {
  const env = {
    ...live(),
    SB_EGRESS: 'chat',
    NEW_API_ORIGIN: 'https://synthetic.invalid',
    SB_MODEL_ALIAS: 'agent-settlement-lab-fixture',
    SB_FIXTURE: 'agent-settlement-lab',
  }
  const cfg = readConfig(env)
  const sender = async () => {
    throw Error('fixture must never receive a generic probe')
  }
  const fixture = 'agent-settlement-lab'
  assert.throws(() => createGateway(cfg, undefined, fixture))
  assert.throws(() => createGateway(readConfig(live()), sender, fixture))

  // A lookalike alias and environment cannot remove confirmation from live mode.
  const liveApp = setup(t, env)
  const normal: Snapshot = (await liveApp.inspect()).json()
  assert.equal(normal.fixture, undefined)
  assert.equal(normal.checks.length, 1)
  assert.equal(normal.checks[0].paid, true)
  assert.equal((await liveApp.probe({ id: 'probe-chat' })).json().error, 'confirmation_required')

  const app = createGateway(cfg, sender, fixture)
  t.after(() => app.close())
  const headers = { host: '127.0.0.1:8788', authorization: 'Bearer ' + cfg.adminKey }
  const status: Snapshot = (await app.admin.inject({ url: '/admin/snapshot', headers })).json()
  assert.equal(status.fixture, fixture)
  assert.deepEqual(status.checks, [])
  const probe = await app.admin.inject({
    method: 'POST',
    url: '/admin/checks',
    headers,
    payload: { id: 'probe-chat', confirm: true, attempt: randomUUID() },
  })
  assert.equal(probe.statusCode, 400)
  assert.equal(probe.json().error, 'unknown_check')
})
test('admin only accepts explicit same-origin requests and fixed bodies', async (t) => {
  const { app, probe, inspect } = setup(t)
  const attempt = { id: 'native' }
  assert.equal((await probe(attempt, 'http://127.0.0.1:8787')).statusCode, 403)
  assert.equal((await probe(attempt, 'null')).statusCode, 403)
  assert.equal((await probe({ ...attempt, prompt: 'do not send' })).statusCode, 400)
  assert.equal((await probe({ id: 'probe-chat', confirm: true })).statusCode, 400)
  assert.equal(
    (await app.admin.inject({ url: '/admin/snapshot', headers: { host: 'localhost' } })).statusCode,
    401,
  )
  assert.equal((await inspect()).json().traces.length, 0)
})
test('native protocol checks the client key and version and distinguishes a late stream failure', async (t) => {
  const { send, inspect } = setup(t)
  const request = chatToMessages(fixtureRequest('broken'))
  const denied = await send(request, true, { 'x-api-key': 'bad' })
  assert.equal(denied.statusCode, 401)
  assert.equal(denied.json().error.type, 'authentication_error')
  assert.equal((await send(request, true, { 'anthropic-version': 'bad' })).statusCode, 400)
  assert.equal((await inspect()).json().traces.length, 0)
  const failed = await send(request)
  assert.equal(failed.statusCode, 200)
  assert.match(failed.body, /event: error\ndata: .*incomplete_stream/)
  assert.doesNotMatch(failed.body, /message_stop|\[DONE\]/)
  const missing = await send(chatToMessages(fixtureRequest('missing')))
  assert.equal(missing.statusCode, 502)
  assert.equal(missing.json().tool_index, 1)
  assert.doesNotMatch(missing.body, /get_rides|toolu_last/)
})
test('native and converted JSON requests both support a second turn of reversed tool results', async (t) => {
  const { send } = setup(t)
  const request = { ...fixtureRequest('parallel'), stream: false, model: 'demo-bridge' }
  const first = (await send(request, false)).json()
  assert.equal(first.model, request.model)
  const message = first.choices[0].message
  const conversation = [
    ...request.messages,
    message,
    ...message.tool_calls
      .toReversed()
      .map((c: any) => ({ role: 'tool', tool_call_id: c.id, content: '10' })),
  ]
  const second = (await send({ ...request, messages: conversation }, false)).json()
  assert.match(second.choices[0].message.content, /20%/)
  const native = (await send(chatToMessages(request))).json()
  assert.equal(native.stop_reason, 'tool_use')
  const replies = native.content
    .toReversed()
    .map((c: any) => ({ type: 'tool_result', tool_use_id: c.id, content: '10' }))
  const last = await send({
    ...chatToMessages(request),
    messages: [
      ...request.messages,
      { role: 'assistant', content: native.content },
      { role: 'user', content: replies },
    ],
  })
  assert.equal(last.json().stop_reason, 'end_turn')
  assert.match(last.json().content[0].text, /20%/)
})
test('bridge replaces all credentials, converts a streaming tool round and does not leak request content', async (t) => {
  const env = live()
  const calls: { url: string; init: RequestInit }[] = []
  const { send, inspect } = setup(t, env, async (url, init) => {
    calls.push({ url, init })
    return new Response(messageFrames('parallel').join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  const request = {
    ...fixtureRequest('parallel'),
    model: 'ride-lab',
    stream_options: { include_usage: true },
  }
  const out = await send(request, false, { 'x-api-key': 'untrusted', 'x-forwarded-for': 'not-forwarded' })
  assert.equal(out.statusCode, 200)
  assert.match(out.body, /tool_calls/)
  assert.match(out.body, /total_tokens":64/)
  assert.ok(out.body.endsWith('data: [DONE]\n\n'))
  assert.equal(calls.length, 1)
  const { url, init } = calls[0]
  assert.equal(url, env.NEW_API_ORIGIN + '/v1/messages')
  assert.equal(init.redirect, 'error')
  assert.deepEqual(init.headers, {
    'content-type': 'application/json',
    'x-api-key': env.NEW_API_KEY,
    'anthropic-version': '2023-06-01',
    accept: 'text/event-stream',
  })
  const wire = JSON.parse(String(init.body))
  assert.equal(wire.model, env.NEW_API_MODEL)
  assert.equal(wire.tools[0].input_schema.type, 'object')
  assert.equal(wire.stream_options, undefined)
  assert.equal(wire.max_tokens, 2048)
  const report = await inspect()
  for (const secret of [
    env.NEW_API_MODEL,
    env.NEW_API_ORIGIN,
    env.NEW_API_KEY,
    env.SB_GATEWAY_KEY,
    env.SB_ADMIN_KEY,
    'get_rides',
    '骑行次数',
    'toolu_last',
  ])
    assert.ok(!report.body.includes(secret))
  assert.equal(report.json().traces[0].path, 'chat-to-messages')
})
test('real probes need confirmation, reject duplicates and cap a single fixed request', async (t) => {
  const env = live()
  const bodies: Record<string, any>[] = []
  const { inspect, probe, app } = setup(t, env, async (_url, init) => {
    bodies.push(JSON.parse(String(init.body)))
    return Response.json(messageResponse('text'))
  })
  assert.equal(
    (
      await app.admin.inject({
        url: '/admin/snapshot',
        headers: { host: 'localhost', authorization: 'Bearer local-inspect' },
      })
    ).statusCode,
    401,
  )
  const snapshot: Snapshot = (await inspect()).json()
  assert.ok(snapshot.checks.every((s) => s.paid))
  assert.deepEqual(snapshot.paths, ['messages', 'chat-to-messages'])
  const request = { id: 'probe-messages', attempt: randomUUID() }
  assert.equal((await probe(request)).statusCode, 400)
  assert.equal((await probe({ ...request, confirm: true, model: 'client-model' })).statusCode, 400)
  assert.equal(bodies.length, 0)
  assert.equal((await probe({ ...request, confirm: true })).json().ok, true)
  assert.equal((await probe({ ...request, confirm: true })).statusCode, 409)
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].max_tokens, 32)
  assert.equal(bodies[0].messages[0].content, 'Reply with OK only.')
  assert.equal(
    (await probe({ id: 'probe-chat-to-messages', attempt: randomUUID(), confirm: true })).json().ok,
    true,
  )
  assert.equal(bodies.length, 2)
})
test('Chat-only upstream rejects native messages and unknown aliases locally', async (t) => {
  let count = 0
  const { send, inspect } = setup(t, { ...live(), SB_EGRESS: 'chat' }, async () => {
    count++
    return Response.json({})
  })
  assert.equal(
    (await send({ ...chatToMessages(fixtureRequest('text')), model: 'ride-lab' })).statusCode,
    400,
  )
  assert.equal(
    (await send({ ...fixtureRequest('text'), model: 'private-unknown-model' }, false)).statusCode,
    404,
  )
  assert.equal(count, 0)
  assert.doesNotMatch((await inspect()).body, /private-unknown-model/)
})

test('oversized request is rejected before dispatch and never persisted', async (t) => {
  let attempts = 0
  const { send, inspect } = setup(t, live(), async () => {
    attempts++
    return Response.json({})
  })
  const response = await send({
    model: 'ride-lab',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'x'.repeat(1024 * 1024) }],
  })
  assert.equal(response.statusCode, 413)
  assert.equal(attempts, 0)
  assert.deepEqual((await inspect()).json().traces, [])
})
test('checks can still correlate by ID after more than a page of concurrent requests', async () => {
  const store = createStore(null)
  try {
    const first: Trace = {
      id: 'first',
      at: Date.now() - 5000,
      route: 'mock',
      stream: true,
      upstreamStatus: 200,
      downstreamStatus: 200,
      outcome: 'ok',
      toolCount: 0,
      durationMs: 1,
    }
    for (let i = 1; i <= 101; i++) store.put({ ...first, id: 'newer-' + i, at: first.at + i })
    store.put(first)
    assert.equal(
      (await store.list(100)).some((row) => row.id === 'first'),
      false,
    )
    assert.deepEqual(await store.get('first'), first)
  } finally {
    await store.close()
  }
})
