import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { readConfig } from '../src/config.ts'
import { createGateway } from '../src/server.ts'
import { fixtureRequest, fixtureFrames, fixtureResponse } from '../src/replay.ts'
import { messageFrames, messageResponse } from '../src/message-fixtures.ts'
import { chatToMessages, parseMessagesStream } from '../src/messages.ts'
import { eventWire, maxEventBytes, parseChatStream, type ChatRequest } from '../src/core.ts'

const encoder = new TextEncoder()
const asStream = (parts: string[]) =>
  new Response(parts.join(''), { headers: { 'content-type': 'text/event-stream' } })
type Egress = 'chat' | 'messages'
type Sender = NonNullable<Parameters<typeof createGateway>[1]>
function upstream(t: TestContext, egress: Egress, sender: Sender, env: NodeJS.ProcessEnv = {}) {
  const cfg = readConfig({
    SB_MODE: 'new-api',
    SB_EGRESS: egress,
    NEW_API_ORIGIN: 'https://example.invalid',
    SB_GATEWAY_KEY: randomUUID(),
    SB_ADMIN_KEY: randomUUID(),
    NEW_API_KEY: randomUUID(),
    NEW_API_MODEL: 'synthetic',
    ...env,
  })
  const app = createGateway(cfg, sender)
  t.after(() => app.close())
  const send = (payload: object | string, native = false) =>
    app.gateway.inject({
      method: 'POST',
      url: native ? '/v1/messages' : '/v1/chat/completions',
      headers: {
        host: 'localhost',
        'content-type': 'application/json',
        ...(native
          ? { 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01' }
          : { authorization: 'Bearer ' + cfg.key }),
      },
      payload: typeof payload === 'string' ? payload : { ...payload, model: cfg.models[0] },
    })
  const last = async () =>
    (
      await app.admin.inject({
        url: '/admin/traces',
        headers: { host: 'localhost', authorization: 'Bearer ' + cfg.adminKey },
      })
    ).json().data[0]
  return { send, last }
}

test('R1 · Explicit Chat IDs stay bound across continuations, finish and usage-only frames', async (t) => {
  const frames = fixtureFrames('parallel', true)
  let wire = frames.slice()
  const api = upstream(t, 'chat', async () => asStream(wire))
  for (const index of [3, frames.length - 3, frames.length - 2]) {
    wire = frames.map((p, i) => (i === index ? p.replace('chatcmpl-demo', 'other') : p))
    const result = await api.send(fixtureRequest('parallel'))
    assert.equal(result.statusCode, 502)
    assert.equal(result.json().error.code, 'response_id_mismatch')
    assert.doesNotMatch(result.body, /get_rides|\[DONE\]/)
    assert.equal((await api.last()).toolCount, 0)
  }
  wire = frames.map((p, i) => ([0, 3].includes(i) ? p.replace('"id":"chatcmpl-demo",', '') : p))
  assert.equal((await api.send(fixtureRequest('parallel'))).statusCode, 200)
  assert.equal((await api.last()).toolCount, 2)
})

test('R1 · A conflict after visible text terminates the stream with a safe error', async (t) => {
  const frames = fixtureFrames('text')
  frames[2] = frames[2].replace('chatcmpl-demo', 'other-id')
  const api = upstream(t, 'chat', async () => asStream(frames))
  const res = await api.send(fixtureRequest('text'))
  assert.equal(res.statusCode, 200)
  assert.match(res.body, /response_id_mismatch/)
  assert.doesNotMatch(res.body, /other-id|本周|\[DONE\]/)
  assert.equal((await api.last()).outcome, 'response_id_mismatch')
})

test('R2/R3 · HTTP JSON checks precede coercion, including native tool blocks and the upstream envelope', async (t) => {
  let count = 0
  let raw = ''
  const api = upstream(t, 'messages', async () => {
    count++
    return new Response(raw)
  })
  const native: Record<string, any> = {
    ...chatToMessages(fixtureRequest('parallel')),
    model: 'ride-lab',
    stream: false,
  }
  const input = JSON.stringify({
    ...native,
    messages: [
      ...native.messages,
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call', name: 'get_rides', input: { week: 'last' } }],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'ok' }] },
    ],
  })
  const ambiguous = ['"week":"this","we\\u0065k":"last"', '"week":9007199254740993']
  for (const fields of ambiguous) {
    const request = input.replace('"week":"last"', fields)
    assert.notEqual(input, request)
    assert.equal((await api.send(request, true)).statusCode, 400)
  }
  const body = JSON.stringify(native)
  assert.equal(
    (await api.send(body.replace('"ride-lab"', '"ride-lab","model":"ride-lab"'), true)).statusCode,
    400,
  )
  assert.equal(count, 0)
  for (const fields of ambiguous) {
    raw = JSON.stringify(messageResponse('parallel')).replace('"week":"last"', fields)
    const res = await api.send(native, true)
    assert.equal(res.statusCode, 502)
    assert.doesNotMatch(res.body, /get_rides|toolu_last/)
    assert.equal((await api.last()).toolCount, 0)
  }
  assert.equal(count, 2)
})

test('R4 · Empty and whitespace-only responses are not successful, valid leading spaces are preserved', async (t) => {
  for (const egress of ['chat', 'messages'] as const) {
    let response: Response
    const api = upstream(t, egress, async () => response)
    const request = fixtureRequest('text')
    const plain = egress === 'chat' ? fixtureResponse('text') : messageResponse('text')
    const empty = JSON.stringify(plain).replace(
      '上周骑行 10,000 次，本周骑行 12,000 次，环比增长 20%。',
      '   ',
    )
    for (const native of egress === 'chat' ? [false] : [true, false]) {
      const req = native ? chatToMessages(request) : request
      response = new Response(empty)
      assert.equal((await api.send({ ...req, stream: false }, native)).statusCode, 502)
      assert.equal((await api.last()).outcome, 'empty_response')
      const frames = egress === 'chat' ? fixtureFrames('text') : messageFrames('text')
      response = asStream(
        frames.map((s) => s.replace(/上周骑行 10,000 次，|本周骑行 12,000 次，|环比增长 20%。/g, '   ')),
      )
      assert.equal((await api.send(req, native)).statusCode, 502)
      assert.equal((await api.last()).outcome, 'empty_response')
      response = asStream(frames.map((s) => s.replace('上周骑行 10,000 次，', '  ')))
      const res = await api.send(req, native)
      assert.equal(res.statusCode, 200)
      const text = res.body
        .split('\n')
        .filter((s) => s.startsWith('data: {'))
        .map((s) => JSON.parse(s.slice(6)))
        .map((f) => (native ? f.delta?.text : f.choices?.[0]?.delta.content))
        .join('')
      assert.equal(text, '  本周骑行 12,000 次，环比增长 20%。')
    }
  }
  const chat = fixtureFrames('text')
  const empty = upstream(t, 'chat', async () => asStream([chat[0], chat.at(-2)!, chat.at(-1)!]))
  assert.equal((await empty.send(fixtureRequest('text'))).statusCode, 502)
  assert.equal((await empty.last()).outcome, 'empty_response')
})

test('R7 · Usage is collected when available, separately from the client include_usage preference', async (t) => {
  for (const egress of ['chat', 'messages'] as const) {
    const api = upstream(t, egress, async () =>
      asStream(egress === 'chat' ? fixtureFrames('text', true) : messageFrames('text')),
    )
    for (const include_usage of [false, true]) {
      const res = await api.send({ ...fixtureRequest('text'), stream_options: { include_usage } })
      assert.equal(res.body.includes('"usage"'), include_usage)
      const row = await api.last()
      assert.deepEqual([row.inputTokens, row.outputTokens], egress === 'chat' ? [20, 24] : [22, 26])
    }
  }
})

test('Chat rejects repeated usage-only events before tool delivery, even when usage is hidden', async (t) => {
  let wire: string[] = []
  const api = upstream(t, 'chat', async () => asStream(wire))
  for (const scenario of ['parallel', 'text'] as const) {
    for (const include_usage of [true, false]) {
      for (const completion_tokens of [24, 25]) {
        wire = fixtureFrames(scenario, true)
        wire.splice(-1, 0, eventWire({ choices: [], usage: { prompt_tokens: 20, completion_tokens } }))
        const res = await api.send({ ...fixtureRequest(scenario), stream_options: { include_usage } })
        assert.equal(res.statusCode, scenario === 'parallel' ? 502 : 200)
        assert.match(res.body, /invalid_event/)
        assert.doesNotMatch(res.body, /get_rides|\[DONE\]|"usage"/)
        const row = await api.last()
        assert.equal(row.outcome, 'invalid_event')
        assert.deepEqual([row.toolCount, row.inputTokens, row.outputTokens], [0, undefined, undefined])
      }
    }
  }
})

test('Chat distinguishes running counts from inline and standalone final usage', async (t) => {
  const wire = fixtureFrames('parallel')
  const api = upstream(t, 'chat', async () => asStream(wire))
  const payload = { ...fixtureRequest('parallel'), stream_options: { include_usage: true } }
  const addUsage = (index: number, completion_tokens: number) => {
    const frame = JSON.parse(wire[index].split('data: ')[1])
    wire[index] = eventWire({ ...frame, usage: { prompt_tokens: 20, completion_tokens } })
  }
  addUsage(0, 0)
  addUsage(1, 2)
  const partial = await api.send(payload)
  assert.equal(partial.statusCode, 200)
  assert.doesNotMatch(partial.body, /"usage"/)
  assert.equal((await api.last()).outputTokens, undefined)
  const final = fixtureFrames('parallel', true).at(-2)!
  wire.splice(-1, 0, final)
  assert.match((await api.send(payload)).body, /"total_tokens":44/)
  wire.splice(-2, 1)
  addUsage(wire.length - 2, 24)
  assert.match((await api.send(payload)).body, /"total_tokens":44/)
  wire.splice(-1, 0, final)
  const same = await api.send(payload)
  assert.equal(same.statusCode, 200)
  assert.equal(same.body.match(/"total_tokens":44/g)?.length, 1)
  // Even matching totals cannot reconcile different input/output splits.
  wire[wire.length - 2] = eventWire({ choices: [], usage: { prompt_tokens: 19, completion_tokens: 25 } })
  const conflict = await api.send(payload)
  assert.equal(conflict.statusCode, 502)
  assert.equal(conflict.json().error.code, 'invalid_event')
  assert.doesNotMatch(conflict.body, /get_rides|\[DONE\]/)
  const row = await api.last()
  assert.deepEqual([row.toolCount, row.inputTokens, row.outputTokens], [0, undefined, undefined])
})

test('Messages rejects a second final delta without recording conflicting counts', async (t) => {
  const wire = messageFrames('parallel')
  wire.splice(-1, 0, wire.at(-2)!.replace('"output_tokens":42', '"output_tokens":43'))
  const api = upstream(t, 'messages', async () => asStream(wire))
  for (const native of [true, false]) {
    const request = fixtureRequest('parallel')
    const res = await api.send(native ? chatToMessages(request) : request, native)
    assert.equal(res.statusCode, 502)
    assert.match(res.body, /invalid_event/)
    assert.doesNotMatch(res.body, /get_rides|message_stop|\[DONE\]/)
    const row = await api.last()
    assert.deepEqual([row.toolCount, row.inputTokens, row.outputTokens], [0, undefined, undefined])
  }
})

test('Interrupted Messages streams retain reported input without treating startup as final output', async (t) => {
  const frames = messageFrames('text')
  const start = JSON.parse(frames[0].split('data: ')[1])
  Object.assign(start.message.usage, {
    cache_read_input_tokens: 3,
    cache_creation_input_tokens: 2,
    output_tokens: 1,
  })
  frames[0] = eventWire(start, true)
  let wire: string[] = []
  const api = upstream(t, 'messages', async () => asStream(wire))
  for (const native of [true, false]) {
    const request = fixtureRequest('text')
    const payload = native ? chatToMessages(request) : request
    for (const [length, status, output] of [
      [1, 502, undefined], // Only message_start, no client frame yet
      [3, 200, undefined], // Text committed, no cumulative usage yet
      [frames.length - 1, 200, 26], // Usage received, still no message_stop
    ] as const) {
      wire = frames.slice(0, length)
      const res = await api.send(payload, native)
      const row = await api.last()
      assert.equal(res.statusCode, status)
      assert.equal(row.outcome, 'incomplete_stream')
      assert.equal(row.inputTokens, 27)
      assert.equal(row.outputTokens, output)
      assert.doesNotMatch(res.body, /message_stop|\[DONE\]/)
    }
    wire = frames.map((line) => line.replace('"output_tokens":26', '"output_tokens":0'))
    assert.equal((await api.send(payload, native)).statusCode, 200)
    const row = await api.last()
    assert.equal(row.outcome, 'ok')
    assert.deepEqual([row.inputTokens, row.outputTokens], [27, 0])
  }
})

test('Chat JSON and SSE distinguish unreported usage, absent totals and inconsistent totals', async (t) => {
  let usage: Record<string, number> | null = null
  for (const stream of [false, true]) {
    const api = upstream(t, 'chat', async () => {
      if (!stream) return Response.json({ ...fixtureResponse('parallel'), usage })
      const wire = fixtureFrames('parallel')
      if (usage) wire.splice(-1, 0, eventWire({ choices: [], usage }))
      return asStream(wire)
    })
    const payload = {
      ...fixtureRequest('parallel'),
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
    }
    usage = null
    const unknown = await api.send(payload)
    assert.equal(unknown.statusCode, 200)
    assert.doesNotMatch(unknown.body, /"usage"/)
    const row = await api.last()
    assert.deepEqual([row.inputTokens, row.outputTokens], [undefined, undefined])
    usage = { prompt_tokens: 8, completion_tokens: 4 }
    const counted = await api.send(payload)
    assert.equal(counted.statusCode, 200)
    assert.match(counted.body, /"total_tokens":12/)
    usage.total_tokens = 1
    const bad = await api.send(payload)
    assert.equal(bad.statusCode, 502)
    assert.equal(bad.json().error.code, 'invalid_response')
    assert.doesNotMatch(bad.body, /get_rides|\[DONE\]/)
    assert.equal((await api.last()).toolCount, 0)
  }
})

test('R8 · Large batches are validated before any delivery, then split into readable Chat events', async (t) => {
  const req: ChatRequest = {
    ...fixtureRequest('text'),
    tools: [
      {
        type: 'function',
        function: {
          name: 'query',
          parameters: { type: 'object', properties: { key: { type: 'string' } } },
        },
      },
    ],
  }
  const args = JSON.stringify({ key: '🚲'.repeat(13500) })
  const calls = Array.from({ length: 5 }, (_, index) => ({
    type: 'function',
    index,
    id: 'item-' + index,
    function: { name: 'query', arguments: args },
  }))
  const late = '🚲中'.repeat(18000)
  const part = (delta: object, finish_reason: string | null = null) =>
    eventWire({ id: 'batch', choices: [{ index: 0, delta, finish_reason }] })
  const chat = [
    ...calls.map((tool) => part({ tool_calls: [tool] })),
    part({ content: late }),
    part({ content: late }),
    part({ content: late }),
    part({}, 'tool_calls'),
    'data: [DONE]\n\n',
  ]
  const native = messageFrames('parallel')
  const messages = [
    native[0],
    ...calls.flatMap(({ id, index }) => [
      eventWire(
        {
          type: 'content_block_start',
          index,
          content_block: { id, type: 'tool_use', name: 'query', input: {} },
        },
        true,
      ),
      eventWire(
        { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: args } },
        true,
      ),
      eventWire({ type: 'content_block_stop', index }, true),
    ]),
    ...native.slice(-2),
  ]
  for (const egress of ['chat', 'messages'] as const) {
    const frames = egress === 'chat' ? chat : messages
    const api = upstream(t, egress, async () => asStream(frames))
    const res = await api.send(req)
    assert.equal(res.statusCode, 200)
    assert.equal((await api.last()).toolCount, 5)
    for (const packet of res.body.split('\n\n').filter(Boolean))
      assert.ok(Buffer.byteLength(packet) + 2 <= maxEventBytes)
    const delivered = []
    let text = ''
    for await (const frame of parseChatStream(new Response(res.body).body!, req)) {
      text += frame.choices[0].delta.content ?? ''
      delivered.push(...(frame.choices[0].delta.tool_calls ?? []))
    }
    assert.deepEqual(delivered, calls)
    assert.equal(text, egress === 'chat' ? late.repeat(3) : '')
    // Corrupt just the last call. No earlier valid siblings may escape.
    const invalid = frames.map((p) => (p.includes('item-4') ? p.replace('query', 'unknown') : p))
    const bad = upstream(t, egress, async () => asStream(invalid))
    const blocked = await bad.send(req)
    assert.equal(blocked.statusCode, 502)
    assert.equal((await bad.last()).toolCount, 0)
    assert.doesNotMatch(blocked.body, /item-0/)
  }
})

test('R8 · Adding native event names never pushes a data-only message beyond the byte cap', async () => {
  const frames = messageFrames('text')
  const raw = JSON.parse(frames[2].split('data: ')[1])
  raw.delta.text = ''
  const room = maxEventBytes - Buffer.byteLength(eventWire(raw))
  raw.delta.text = 'a'.repeat(room)
  frames[2] = eventWire(raw)
  const req = chatToMessages(fixtureRequest('text'))
  let content = ''
  for await (const frame of parseMessagesStream(asStream(frames).body!, req, 'messages', 'demo-text')) {
    assert.ok(Buffer.byteLength(eventWire(frame, true)) <= maxEventBytes)
    content += frame.delta?.text ?? ''
  }
  assert.equal(content, raw.delta.text + '本周骑行 12,000 次，环比增长 20%。')
})

function delayedFrames(beats: string[], frames: string[], wait: number) {
  return async (_url: string, init: RequestInit) => {
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (beats.length) {
          await delay(wait, undefined, { signal: init.signal ?? undefined })
          controller.enqueue(encoder.encode(beats.shift()!))
        } else {
          controller.enqueue(encoder.encode(frames.join('')))
          controller.close()
        }
      },
    })
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  }
}
test('U2 · Upstream byte activity including SSE comments, ping and partial lines renews the idle timer', async (t) => {
  for (const egress of ['chat', 'messages'] as const) {
    const frames = egress === 'chat' ? fixtureFrames('text') : messageFrames('text')
    const heartbeat = egress === 'chat' ? ': heartbeat\n\n' : 'event: ping\ndata: {"type":"ping"}\n\n'
    const first = frames.shift()!
    const pieces = [...Array(5).fill(heartbeat), ...first.slice(0, 5)]
    frames.unshift(first.slice(5))
    const api = upstream(t, egress, delayedFrames(pieces, frames, 35), {
      SB_IDLE_MS: '150',
      SB_TIMEOUT_MS: '3000',
    })
    const res = await api.send(fixtureRequest('text'))
    assert.equal(res.statusCode, 200)
    assert.match(res.body, /20%/)
    assert.equal((await api.last()).outcome, 'ok')
  }
})
test('U2 · Silence still expires and continuous pings never bypass the total deadline', async (t) => {
  for (const silent of [true, false]) {
    const beats = silent ? [': heartbeat\n\n'] : Array(30).fill(': heartbeat\n\n')
    const api = upstream(t, 'chat', delayedFrames(beats, fixtureFrames('text'), silent ? 500 : 20), {
      SB_IDLE_MS: silent ? '50' : '500',
      SB_TIMEOUT_MS: silent ? '2000' : '150',
    })
    const res = await api.send(fixtureRequest('text'))
    assert.equal(res.statusCode, 504)
    assert.equal((await api.last()).outcome, 'timeout')
  }
})
