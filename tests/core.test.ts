import assert from 'node:assert/strict'
import test from 'node:test'
import {
  parseChatResponse,
  parseChatStream,
  validateChatRequest,
  ProtocolError,
  type ChatRequest,
  type Packet,
} from '../src/core.ts'

const fn = {
  name: 'read_week',
  parameters: {
    type: 'object',
    properties: { week: { type: 'string', enum: ['last', 'this'] } },
    required: ['week'],
    additionalProperties: false,
  },
}
const user = { role: 'user', content: '对比两周' }
const request: ChatRequest = {
  model: 'public',
  stream: true,
  messages: [user],
  tools: [{ type: 'function', function: fn }],
}
const calls = ['last', 'this'].map((week, i) => ({
  id: 'c' + i,
  type: 'function',
  function: { name: fn.name, arguments: JSON.stringify({ week }) },
}))
const encoder = new TextEncoder()
async function* split(value: string, size = 13) {
  const bytes = encoder.encode(value)
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size)
}
const send = (obj: object) => 'data: ' + JSON.stringify(obj) + '\r\n\r\n'
const part = (delta: object, finish_reason: string | null = null) =>
  send({ id: 'up-id', model: 'internal', created: 1, choices: [{ index: 0, delta, finish_reason }] })
const done = 'data: [DONE]\r\n\r\n'
const role = part({ role: 'assistant' })
const finish = part({}, 'tool_calls')
const initial =
  role +
  part({
    tool_calls: calls.map((c, index) => ({
      ...c,
      index,
      function: { name: fn.name, arguments: '{"week":' },
    })),
  })
const args = (index: number, fragment: string) =>
  part({ tool_calls: [{ index, function: { arguments: fragment } }] })
const complete = initial + args(1, '"this"}') + args(0, '"last"}') + finish
const reject = (code: string, index?: number) => (err: unknown) =>
  err instanceof ProtocolError && err.code === code && (index === undefined || index === err.index)
async function collect(source: string, size = 13, req = request, onPacket?: (packet: Packet) => void) {
  const out = []
  for await (const event of parseChatStream(split(source, size), req, onPacket)) out.push(event)
  return out
}

test('request allowlist and constrained schemas fail closed', () => {
  assert.deepEqual(validateChatRequest(request), request)
  for (const invalid of [
    { n: 2 },
    { model: '' },
    { url: 'remote' },
    { temperature: '1' },
    { stream: 'yes' },
    { max_tokens: 0 },
    { max_tokens: 1, max_completion_tokens: 2 },
    { messages: [] },
    { messages: [user, { role: 'system', content: 'unexpected' }] },
    { tools: [...request.tools!, ...request.tools!] },
    {
      tools: [{ type: 'function', function: { ...fn, parameters: { type: 'object', $ref: 'external' } } }],
    },
  ]) {
    assert.throws(() => validateChatRequest({ ...request, ...invalid }), ProtocolError)
  }
})

test('assistant tool calls and reordered result pairs are valid, incomplete or duplicate results fail', () => {
  const history = [user, { role: 'assistant', content: null, tool_calls: calls }]
  const result = (tool_call_id: string) => ({ role: 'tool', content: 'ok', tool_call_id })
  const validate = (...messages: object[]) => validateChatRequest({ ...request, messages })
  validate(...history, result('c1'), result('c0'), user)
  assert.throws(() => validate(...history, result('c1')), reject('invalid_tool_results'))
  assert.throws(() => validate(...history, result('c0'), result('c0')), reject('invalid_tool_results'))
  assert.throws(() => validate(...history, user), reject('invalid_tool_results'))
  assert.throws(() => validate(user, result('orphan')), reject('invalid_tool_results'))
})

test('UTF-8, comments, CRLF / LF / CR and multiline data survive 100 byte split sizes', async () => {
  const sample =
    ':ping\r\n\r\n' +
    role +
    part({ content: '上周的🚲' }, 'stop').replace(',"choices"', ',\r\ndata: "choices"') +
    done
  for (let n = 1; n <= 100; n++) {
    const chunks = await collect(sample.replaceAll('\r\n', ['\r\n', '\n', '\r'][n % 3]), n)
    assert.equal(chunks[1].choices[0].delta.content, '上周的🚲')
    assert.equal(chunks[2].choices[0].finish_reason, 'stop')
    assert.ok(chunks.every((c) => c.model === request.model))
  }
})

test('fragments are grouped by index and emitted only after the full terminal signal', async () => {
  const packets: Packet[] = []
  const chunks = await collect(complete + done, 13, request, (p) => packets.push(p))
  assert.deepEqual(
    packets.map((p) => p.index),
    [0, 1, 1, 0],
  )
  assert.deepEqual(
    chunks[1].choices[0].delta.tool_calls,
    calls.map((c, index) => ({ ...c, index })),
  )
  assert.equal(chunks.at(-1)!.choices[0].finish_reason, 'tool_calls')
})

test('text following tool calls stays behind the validated batch and cannot commit a broken response', async () => {
  const tail = part({ content: '后续提示' })
  const source = initial + args(0, '"last"}') + tail
  await assert.rejects(
    parseChatStream(split(source + finish + done), request).next(),
    reject('invalid_tool_arguments', 1),
  )
  const chunks = await collect(source + args(1, '"this"}') + finish + done)
  assert.equal(chunks[1].choices[0].delta.tool_calls.length, 2)
  assert.equal(chunks[2].choices[0].delta.content, '后续提示')
})

test('missing, mismatched and interrupted batches never release the valid sibling or role', async () => {
  const first = initial + args(0, '"last"}')
  const cases: [string, string, number?][] = [
    [first + finish + done, 'invalid_tool_arguments', 1],
    [first + args(1, '"other"}') + finish + done, 'schema_mismatch', 1],
    [first + args(1, '"this","extra":true}') + finish + done, 'schema_mismatch', 1],
    [first + args(1, '"this"}') + part({}, 'length') + done, 'invalid_finish'],
    [complete.replace('"id":"c1"', '"id":"c0"') + done, 'invalid_tool_call', 1],
    [complete + done.slice(0, -2), 'incomplete_stream'],
    [complete, 'incomplete_stream'],
    [initial + args(0, 'x'.repeat(65536)), 'size_limit', 0],
  ]
  for (const [source, code, index] of cases) {
    await assert.rejects(parseChatStream(split(source, 97), request).next(), reject(code, index))
  }
})

test('usage is requested explicitly and arrives after finish, without a spurious text token', async () => {
  const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }
  const src = role + part({ content: 'hi' }, 'stop') + send({ choices: [], usage }) + done
  const chunks = await collect(src, 23, { ...request, stream_options: { include_usage: true } })
  assert.deepEqual(chunks.at(-1)?.usage, usage)
  assert.deepEqual(chunks.at(-1)?.choices, [])
  assert.equal((await collect(src)).at(-1)?.choices[0].finish_reason, 'stop')
})

test('streamed text remains partial when the upstream sends an error or omits DONE', async () => {
  const first = role + part({ content: 'hello' })
  for (const [tail, code] of [
    [part({}, 'stop'), 'incomplete_stream'],
    [send({ error: { message: 'do not reveal' } }), 'upstream_error'],
    ['event: error\ndata: hidden\n\n', 'upstream_error'],
    ['data: bad data\n\n', 'invalid_event'],
    ['data: ' + 'x'.repeat(262145) + '\n\n', 'size_limit'],
  ]) {
    const stream = parseChatStream(split(first + tail, 512), request)
    await stream.next()
    assert.equal((await stream.next()).value.choices[0].delta.content, 'hello')
    await assert.rejects(stream.next(), reject(code))
  }
})

test('Chat refusals withhold the marked frame and pending tools, with a distinct safe error', async () => {
  const refused = (e: unknown) =>
    e instanceof ProtocolError && e.code === 'refused' && e.message === 'refused'
  const message = { role: 'assistant', content: 'hidden' }
  const reply = (finish_reason: string, refusal: string | null) =>
    parseChatResponse(
      {
        choices: [{ index: 0, message: { ...message, refusal }, finish_reason }],
      },
      request,
    )
  assert.throws(() => reply('stop', 'hidden'), refused)
  assert.throws(() => reply('content_filter', null), refused)
  assert.throws(() => reply('unknown', null), reject('invalid_finish'))
  assert.equal(reply('stop', null).choices[0].message.content, 'hidden')
  for (const frame of [
    part({ content: 'hidden', refusal: 'hidden' }),
    part({ content: 'hidden' }, 'content_filter'),
    send({ choices: [{ index: 0, finish_reason: 'content_filter' }] }),
    send({ refusal: 'hidden' }),
  ]) {
    await assert.rejects(parseChatStream(split(role + frame + done), request).next(), refused)
  }
  await assert.rejects(
    parseChatStream(split(initial + part({}, 'content_filter') + done), request).next(),
    refused,
  )
})

test('stopping consumption cancels a readable stream', async () => {
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(encoder.encode(role + part({ content: 'hi' })))
    },
    cancel() {
      cancelled = true
    },
  })
  for await (const chunk of parseChatStream(stream, request)) {
    if (chunk.choices[0].delta.content) break
  }
  assert.ok(cancelled)
})

test('non-streaming responses enforce identical tool validation and hide provider metadata', () => {
  const input = {
    id: 'chat',
    created: 1,
    model: 'private',
    opaque: 'hidden',
    choices: [
      {
        index: 0,
        finish_reason: 'tool_calls',
        message: { role: 'assistant', content: null, tool_calls: calls },
      },
    ],
  }
  const out = parseChatResponse(input, request)
  assert.equal(out.model, 'public')
  assert.ok(!('opaque' in out))
  assert.deepEqual(out.choices[0].message.tool_calls, calls)
  const invalid = structuredClone(input)
  invalid.choices[0].message.tool_calls[1].function.arguments = '{}'
  assert.throws(() => parseChatResponse(invalid, request), reject('schema_mismatch', 1))
  assert.throws(() => parseChatResponse(input, { ...request, tools: [] }), reject('invalid_tool_call', 0))
})
