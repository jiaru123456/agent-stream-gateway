import assert from 'node:assert/strict'
import test from 'node:test'
import { parseChatStream, ProtocolError } from '../src/core.ts'
import { chatToMessages } from '../src/messages.ts'
import { fixtureFrames, fixtureRequest } from '../src/replay.ts'
import { parseToolJSON, parseWireJSON, validateJSONTokens, validateToolValue } from '../src/tool-json.ts'

const rejected = { name: 'SyntaxError', message: 'invalid_json' }

test('R2: duplicate keys are compared after decoding and scoped to their own object', () => {
  for (const raw of [
    '{"week":"other","week":"last"}',
    '{"outer":[{"week":"last","we\\u0065k":"this"}]}',
    '{"骑行":1,"\\u9a91\\u884c" \r\n : 2}',
    '{"🚲":1,"\\ud83d\\udeb2":2}',
    '{"a\\"b":1,"a\\u0022b":2}',
    '{"a\\\\b":1,"a\\u005cb":2}',
    '{"":null,"":false}',
    '{"x":1,"a":{"x":1},"x":1}',
  ]) {
    assert.throws(() => validateJSONTokens(raw), rejected)
    assert.throws(() => parseToolJSON(raw), rejected)
  }
  const value = {
    x: { x: 1 },
    X: 2,
    a: [{ x: 1 }, { x: 2 }],
    literal: '{"x": 1, "x": 2, "n": 999999999999999999999}',
    escaped: 'quote " \\ { } ] [ : ,',
  }
  assert.deepEqual(parseToolJSON(JSON.stringify(value)), value)
})

test('R3: non-finite, unsafe and lossy numbers are never accepted as wire values', () => {
  for (const literal of [
    '9007199254740993',
    '-9007199254740992',
    '9007199254740992.0',
    '9.007199254740993E+15',
    '9007199254740991.1',
    '0.10000000000000001',
    '1e400',
    '-1E-400',
  ]) {
    assert.throws(() => parseWireJSON('{"input":[{"id":' + literal + '}]}'), rejected)
    assert.equal(parseToolJSON(JSON.stringify(literal)), literal)
  }
  const valid = '[9007199254740991,-9007199254740991,1.2,12e-1,1.20,1.200e+00,-0.00e-40,5e-324,0.3000,1e-4]'
  assert.deepEqual(parseWireJSON(valid), JSON.parse(valid))
})

test('duplicate argument keys across SSE fragments reject the entire Chat batch', async () => {
  const frames = fixtureFrames('parallel')
  // Only the last fragment of the second call changes. Its first key arrived in an earlier event.
  const last = frames.findIndex((s) => s.includes('\\"this\\"}'))
  assert.ok(last >= 0)
  const packet = JSON.parse(frames[last].slice(6))
  packet.choices[0].delta.tool_calls[0].function.arguments = '"last","we\\u0065k":"this"}'
  frames[last] = 'data: ' + JSON.stringify(packet) + '\n\n'
  const stream = new Response(frames.join('')).body!
  let count = 0
  await assert.rejects(
    async () => {
      for await (const _frame of parseChatStream(stream, fixtureRequest('parallel'))) count++
    },
    (e) => e instanceof ProtocolError && e.code === 'invalid_tool_arguments' && e.index === 1,
  )
  assert.equal(count, 0)
})

test('Chat history rejects lossy numeric IDs and keeps string IDs intact on the Messages wire', () => {
  const request = (args: string) => ({
    model: 'demo-bridge',
    messages: [
      { role: 'user', content: 'lookup' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: args } }],
      },
      { role: 'tool', content: 'ok', tool_call_id: 'call_1' },
    ],
  })
  assert.throws(() => chatToMessages(request('{"id":9007199254740993}')), ProtocolError)
  const converted = chatToMessages(request('{"id":"9007199254740993"}'))
  assert.deepEqual(converted.messages[1].content[0].input, { id: '9007199254740993' })
})

test('native tool input preserves long string IDs and rejects invalid nested numbers', () => {
  for (const n of [NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1])
    assert.throws(() => validateToolValue({ rows: [{ payload: [n] }] }), rejected)
  const record = { id: '9007199254740993', count: 3, delta: -0.4, extras: [true, null, 'ok'] }
  assert.doesNotThrow(() => validateToolValue(record))
  assert.equal(record.id, '9007199254740993')
})

test('malformed syntax is rejected without reflecting the input in the error', () => {
  for (const raw of [
    '',
    'not-json',
    '{"private":"oops',
    '{"private":"oops\\',
    '{"private":null,}',
    '{"\\uZZZZ":false}',
    '[123 456]',
    '1+2',
    '01',
    '1.',
  ])
    assert.throws(() => parseToolJSON(raw), rejected)
})

test('bounded JSON nesting, escaped strings and large inputs', () => {
  const nested = (n: number) => '['.repeat(n) + '1' + ']'.repeat(n)
  assert.doesNotThrow(() => parseWireJSON(nested(128)))
  assert.throws(() => parseWireJSON(nested(129)), rejected)
  assert.throws(() => validateToolValue(JSON.parse(nested(129))), rejected)
  const circular: unknown[] = []
  circular.push(circular)
  assert.throws(() => validateToolValue(circular), rejected)
  const large = '"' + '\\\\'.repeat(524287) + '"'
  assert.equal(parseWireJSON(large), JSON.parse(large))
})
