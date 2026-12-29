import assert from 'node:assert/strict'
import test from 'node:test'
import { ProtocolError, type ChatRequest } from '../src/core.ts'
import {
  chatToMessages,
  parseMessagesResponse,
  parseMessagesStream,
  validateMessagesRequest,
  type MessageObject,
} from '../src/messages.ts'

const alias = 'public'
const user = { role: 'user', content: '对比两周 🚲' }
const schema = {
  type: 'object',
  properties: { week: { type: 'string', enum: ['last', 'this'] } },
  additionalProperties: false,
  required: ['week'],
}
const tool = { name: 'read_week', description: '读一周', input_schema: schema }
const native = { model: alias, max_tokens: 256, messages: [user], tools: [tool] }
const text = (text: string) => ({ type: 'text', text })
const uses = ['last', 'this'].map((week, i) => ({
  type: 'tool_use',
  id: 'id' + i,
  name: tool.name,
  input: { week },
}))
const calls = uses.map(({ id, input }) => ({
  type: 'function',
  id,
  function: { name: tool.name, arguments: JSON.stringify(input) },
}))
const results = ['id1', 'id0'].map((tool_use_id) => ({ type: 'tool_result', tool_use_id, content: 'ok' }))
const chat: ChatRequest = {
  model: alias,
  messages: [
    { role: 'system', content: '请比较' },
    user,
    { role: 'assistant', content: '查询', tool_calls: calls },
    ...results.map((r) => ({ role: 'tool', tool_call_id: r.tool_use_id, content: r.content })),
  ],
  n: 1,
  stream: true,
  stream_options: { include_usage: true },
  tools: [
    { type: 'function', function: { name: tool.name, description: tool.description, parameters: schema } },
  ],
  tool_choice: 'auto',
}
const err = (code: string, index?: number) => (error: unknown) =>
  error instanceof ProtocolError && error.code === code && (index === undefined || error.index === index)

test('Chat system and tool declarations convert, preserving reordered results in one user turn', () => {
  const converted = chatToMessages(chat)
  assert.deepEqual(converted, {
    ...native,
    max_tokens: 2048,
    system: '请比较',
    stream: true,
    tool_choice: { type: 'auto' },
    messages: [
      user,
      { role: 'assistant', content: [text('查询'), ...uses] },
      { role: 'user', content: results },
    ],
  })
  assert.equal(validateMessagesRequest(converted), converted)
  assert.equal(chat.messages[2].tool_calls[0].function.arguments, '{"week":"last"}')
  for (const unsupported of [
    { temperature: 1.1 },
    { max_completion_tokens: 10 },
    { tool_choice: 'required' },
    { n: 2 },
    { stop: ['end'] },
  ])
    assert.throws(() => chatToMessages({ ...chat, ...unsupported }), err('unsupported_field'))
  assert.throws(
    () => chatToMessages({ ...chat, messages: chat.messages.slice(0, -1) }),
    err('invalid_tool_results'),
  )
})

test('native request validates block kinds and schemas without flattening accepted inputs', () => {
  const valid = {
    ...native,
    system: [text('规则')],
    messages: [
      user,
      { role: 'assistant', content: uses },
      {
        role: 'user',
        content: [{ ...results[0], content: [text('错误')], is_error: true }, results[1], text('继续')],
      },
    ],
  }
  assert.equal(validateMessagesRequest(valid), valid)
  const history = valid.messages.slice(0, -1)
  for (const content of [
    [results[0]],
    [results[0], results[0]],
    [text('继续'), ...results],
    [{ ...results[0], tool_use_id: 'other' }, results[1]],
    [{ ...results[0], is_error: 1 }, results[1]],
  ]) {
    assert.throws(
      () => validateMessagesRequest({ ...native, messages: [...history, { role: 'user', content }] }),
      err('invalid_tool_results'),
    )
  }
  for (const invalid of [
    { system: [{ type: 'image' }] },
    { system: [{ ...text('hi'), cache_control: {} }] },
    { metadata: {} },
    { stop_sequences: ['x'] },
    { temperature: 1.5 },
    { temperature: { toString: null } },
    { stream: 1 },
    { max_tokens: 0 },
    { max_tokens: undefined },
    { messages: [{ role: 'user', content: [{ type: 'image' }] }] },
    { messages: [] },
    { messages: [{ role: 'system', content: 's' }, user] },
    { tools: [{ ...tool, input_schema: { type: 'object', allOf: [] } }] },
    { tools: [tool, tool] },
    { tools: [null] },
    { tool_choice: { type: 'any' } },
  ])
    assert.throws(() => validateMessagesRequest({ ...native, ...invalid }), ProtocolError)
})

const usage = {
  input_tokens: 7,
  cache_creation_input_tokens: 3,
  cache_read_input_tokens: 5,
  output_tokens: 9,
}
const projectedUsage = { prompt_tokens: 15, completion_tokens: 9, total_tokens: 24 }
const response = {
  type: 'message',
  id: 'msg_id',
  model: 'internal',
  role: 'assistant',
  content: uses,
  usage: { ...usage, cache_creation: { opaque: 'hidden' } },
  stop_reason: 'tool_use',
  stop_sequence: null,
  private: 'hidden',
}

test('JSON converts verified calls and cache counts, retaining only whitelisted response fields', () => {
  const result = parseMessagesResponse(response, native, 'chat', alias)
  assert.equal(result.model, alias)
  assert.deepEqual(result.usage, projectedUsage)
  assert.deepEqual(result.choices, [
    {
      index: 0,
      finish_reason: 'tool_calls',
      message: { role: 'assistant', content: null, tool_calls: calls },
    },
  ])
  const direct = parseMessagesResponse(response, native, 'messages', alias)
  assert.deepEqual(direct, {
    type: 'message',
    model: alias,
    id: response.id,
    role: 'assistant',
    content: uses,
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage,
  })
  for (const [stop_reason, finish] of [
    ['end_turn', 'stop'],
    ['max_tokens', 'length'],
  ]) {
    const result = parseMessagesResponse(
      { ...response, content: [text('a'), text('b')], stop_reason },
      native,
      'chat',
      alias,
    )
    assert.equal(result.choices[0].finish_reason, finish)
    assert.equal(result.choices[0].message.content, 'ab')
  }
})

test('JSON fails closed on unsupported blocks, bad stops and undeclared or invalid calls', () => {
  for (const output of ['chat', 'messages'] as const) {
    const parse = (patch: object) => parseMessagesResponse({ ...response, ...patch }, native, output, alias)
    assert.throws(() => parse({ type: 'error', error: { message: 'hidden' } }), err('upstream_error'))
    assert.throws(() => parse({ content: [uses[0], { ...uses[1], input: {} }] }), err('schema_mismatch', 1))
    assert.throws(() => parse({ content: [uses[0], uses[0]] }), err('invalid_tool_call', 1))
    for (const patch of [
      { stop_reason: 'max_tokens' },
      { stop_reason: 'end_turn' },
      { stop_sequence: 'x' },
      { id: '' },
      { content: [] },
      { content: [{ type: 'thinking' }] },
      { usage: { input_tokens: -1, output_tokens: 0 } },
      { content: [{ ...uses[0], name: 'other' }] },
      { content: [text('hi')] },
    ])
      assert.throws(() => parse(patch), ProtocolError)
  }
})

const start = {
  type: 'message_start',
  message: { ...response, content: [], stop_reason: null, usage: { ...response.usage, output_tokens: 1 } },
}
const finish = (stop_reason = 'tool_use') => ({
  type: 'message_delta',
  delta: { stop_reason, stop_sequence: null },
  usage: { output_tokens: 9 },
})
const stop = { type: 'message_stop' }
const begin = (index: number, content_block: object) => ({
  type: 'content_block_start',
  index,
  content_block,
})
const delta = (index: number, delta: object) => ({ type: 'content_block_delta', index, delta })
const close = (index: number) => ({ type: 'content_block_stop', index })
const txt = (i: number, textValue: string) => [
  begin(i, text('')),
  delta(i, { type: 'text_delta', text: textValue }),
  close(i),
]
const use = (i: number, n: number, parts = ['{"week":', JSON.stringify(uses[n].input.week) + '}']) => [
  begin(i, { ...uses[n], input: {} }),
  ...parts.map((partial_json) => delta(i, { type: 'input_json_delta', partial_json })),
  close(i),
]
const frames = [start, ...use(0, 0), ...use(1, 1), finish(), stop]
const event = (frame: MessageObject) =>
  'event: ' + frame.type + '\r\ndata: ' + JSON.stringify(frame) + '\r\n\r\n'
const wire = (frames: MessageObject[]) => frames.map(event).join('')
const encoder = new TextEncoder()
async function* bytes(input: string, width = 19) {
  const all = encoder.encode(input)
  for (let i = 0; i < all.length; i += width) yield all.subarray(i, i + width)
}
async function collect(
  source: string,
  output: 'messages' | 'chat',
  includeUsage = false,
  width = 19,
  request: MessageObject = native,
) {
  const result: MessageObject[] = []
  for await (const frame of parseMessagesStream(bytes(source, width), request, output, alias, {
    includeUsage,
  })) {
    result.push(frame)
  }
  return result
}

test('native SSE validates all fragments as a batch and preserves ordering across UTF-8 splits', async () => {
  const source = [
    start,
    { type: 'ping' },
    ...txt(0, user.content),
    ...use(1, 0),
    ...use(2, 1),
    finish(),
    stop,
  ]
  const result = await collect(': comment\r\n\r\n' + wire(source), 'messages', false, 1)
  assert.equal(result[0].message.model, alias)
  assert.deepEqual(result.slice(1), source.slice(2))
  assert.doesNotMatch(JSON.stringify(result), /internal|hidden/)
})

test('Chat SSE maps contiguous calls to a single delta, indexes tools separately and reports cumulative usage once', async () => {
  const source = wire([
    start,
    ...txt(0, user.content),
    ...use(1, 0),
    ...use(2, 1),
    ...txt(3, '继续'),
    finish(),
    stop,
  ])
  const result = await collect(source, 'chat', true)
  assert.ok(result.every((f) => f.model === alias && f.object === 'chat.completion.chunk'))
  assert.deepEqual(
    result.slice(0, -1).map((f) => f.choices[0].delta),
    [
      { role: 'assistant' },
      { content: user.content },
      { tool_calls: calls.map((c, index) => ({ ...c, index })) },
      { content: '继续' },
      {},
    ],
  )
  assert.equal(result.at(-2)!.choices[0].finish_reason, 'tool_calls')
  assert.deepEqual(result.at(-1)!.choices, [])
  assert.deepEqual(result.at(-1)!.usage, projectedUsage)
  assert.equal((await collect(source, 'chat')).length, result.length - 1)
  const separated = await collect(
    wire([start, ...use(0, 0), ...txt(1, '注释'), ...use(2, 1), finish(), stop]),
    'chat',
  )
  assert.equal(separated[1].choices[0].delta.tool_calls[0].index, 0)
  assert.equal(separated[2].choices[0].delta.content, '注释')
  assert.equal(separated[3].choices[0].delta.tool_calls[0].index, 1)
})

test('stream projection maps max_tokens to length, supports bare data and mixed line endings', async () => {
  const source = wire([start, ...txt(0, '未完成'), finish('max_tokens'), stop])
    .replace('event: content_block_delta\r\n', '')
    .replace(',"text":"未完成"', ',\r\ndata: "text":"未完成"')
  for (const separator of ['\r', '\n', '\r\n']) {
    const result = await collect(source.replaceAll('\r\n', separator), 'chat')
    assert.equal(result[1].choices[0].delta.content, '未完成')
    assert.equal(result[2].choices[0].finish_reason, 'length')
  }
})

test('no tool batch or empty start escapes before full validation and message_stop', async () => {
  const second = (parts: string[]) =>
    wire([start, ...use(0, 0), ...use(1, 1, parts), ...txt(2, '稍候'), finish(), stop])
  const cases: [string, string, number?][] = [
    [second(['{"week":']), 'invalid_tool_arguments', 1],
    [second(['{"week":1}']), 'schema_mismatch', 1],
    [second(['a'.repeat(65537)]), 'size_limit', 1],
    [wire([start, ...use(0, 0), ...use(1, 0), finish(), stop]), 'invalid_tool_call', 1],
    [wire([...frames.slice(0, -2), finish('max_tokens'), stop]), 'invalid_finish'],
    [wire([...frames.slice(0, -2), finish('refusal'), stop]), 'refused'],
    [wire([...frames.slice(0, -2), finish('pause_turn'), stop]), 'invalid_finish'],
    [wire(frames.slice(0, -1)), 'incomplete_stream'],
    [wire([start, ...use(0, 0), stop]), 'invalid_event'],
    [wire([start, begin(1, text(''))]), 'invalid_event'],
    [wire([start, begin(0, text('')), finish()]), 'invalid_event'],
    [
      wire([start, begin(0, text('')), delta(0, { type: 'input_json_delta', partial_json: '{}' })]),
      'invalid_event',
    ],
    [wire([start, begin(0, { type: 'thinking' })]), 'invalid_event'],
    [wire([start, start]), 'invalid_event'],
    [wire(frames).replace('event: message_stop', 'event: ping'), 'invalid_event'],
    [wire([start, ...use(0, 0), { type: 'error', error: { message: 'hidden' } }]), 'upstream_error'],
    [wire([start]) + 'event: error\ndata: opaque\n\n', 'upstream_error'],
  ]
  for (const output of ['chat', 'messages'] as const)
    for (const [source, code, index] of cases) {
      const parser = parseMessagesStream(bytes(source, 257), native, output, alias)
      await assert.rejects(parser.next(), err(code, index))
    }
})

test('text streams before EOF, but errors after text withhold later calls and success', async () => {
  const input = [start, ...txt(0, '已开始'), ...use(1, 0), ...use(2, 1, ['{']), finish(), stop]
  let progress = 0
  const parser = parseMessagesStream(bytes(wire(input)), native, 'chat', alias, {
    onProgress: () => progress++,
  })
  assert.equal((await parser.next()).value.choices[0].delta.role, 'assistant')
  assert.equal((await parser.next()).value.choices[0].delta.content, '已开始')
  assert.equal(progress, 3)
  await assert.rejects(parser.next(), err('invalid_tool_arguments', 1))
  assert.ok(progress > 3)
})

test('a tool with no parameters can send an empty input object and no fragments', async () => {
  const request = {
    ...native,
    tools: [{ ...tool, input_schema: { type: 'object', additionalProperties: false } }],
  }
  const input = wire([start, ...use(0, 0, []), finish(), stop])
  const result = await collect(input, 'chat', false, 19, request)
  assert.equal(result[1].choices[0].delta.tool_calls[0].function.arguments, '{}')
  await assert.rejects(
    parseMessagesStream(bytes(input), native, 'chat', alias).next(),
    err('schema_mismatch', 0),
  )
})

test('pending text after a tool is bounded even when each individual event is small', async () => {
  const piece = delta(1, { type: 'text_delta', text: 'a'.repeat(150_000) })
  const input = wire([start, ...use(0, 0), begin(1, text('')), ...Array(7).fill(piece)])
  const parser = parseMessagesStream(bytes(input, 16384), native, 'messages', alias)
  await assert.rejects(parser.next(), err('size_limit'))
})

test('ending consumption cancels a live upstream after the first text block', async () => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(wire([start, ...txt(0, '开始')])))
    },
    cancel() {
      cancelled = true
    },
  })
  for await (const frame of parseMessagesStream(body, native, 'messages', alias)) {
    if (frame.type === 'content_block_stop') break
  }
  assert.ok(cancelled)
})

test('Messages flags refusals before projecting content, including empty refusal responses', async () => {
  const refused = (e: unknown) =>
    e instanceof ProtocolError && e.code === 'refused' && e.message === 'refused'
  for (const output of ['messages', 'chat'] as const) {
    const parse = (patch: object) => parseMessagesResponse({ ...response, ...patch }, native, output, alias)
    assert.throws(() => parse({ refusal: 'hidden' }), refused)
    assert.throws(() => parse({ content: [], stop_reason: 'refusal' }), refused)
    assert.throws(
      () => parse({ content: [{ ...text('hidden'), refusal: 'hidden' }], stop_reason: 'end_turn' }),
      refused,
    )
    assert.throws(() => parse({ stop_reason: 'pause_turn' }), err('invalid_finish'))
    for (const input of [
      [start, finish('refusal'), stop],
      [{ ...start, message: { ...start.message, refusal: 'hidden' } }],
      [start, begin(0, { ...text('hidden'), refusal: 'hidden' })],
      [start, begin(0, text('')), delta(0, { type: 'text_delta', text: 'hidden', refusal: 'hidden' })],
      [start, { ...begin(0, text('hidden')), refusal: 'hidden' }],
    ]) {
      await assert.rejects(parseMessagesStream(bytes(wire(input)), native, output, alias).next(), refused)
    }
  }
})
