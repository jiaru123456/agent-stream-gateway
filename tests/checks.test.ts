import { test } from 'node:test'
import assert from 'node:assert/strict'
import { begin, complete, interrupt, type Runs } from '../console/runs.ts'
import { checkOutput, demoChecks, liveChecks, type CheckResult } from '../src/checks.ts'
import { messageResponse } from '../src/message-fixtures.ts'
import { fixtureResponse } from '../src/replay.ts'
import type { Trace } from '../src/store.ts'

const demo = (id: string) => demoChecks.find((c) => c.id === id)!
const trace: Trace = {
  id: 'demo',
  at: 1,
  route: 'mock',
  stream: true,
  upstreamStatus: 200,
  downstreamStatus: 200,
  outcome: 'ok',
  toolCount: 0,
  durationMs: 12,
}
const completed = (id: string): CheckResult => ({
  id,
  ok: true,
  traceId: 'demo',
  reason: 'pass',
  outcome: 'ok',
  durationMs: 12,
})

test('U1 · a new batch clears all selected results before the first network request', () => {
  let first: Runs = {}
  for (const { id } of demoChecks) first = complete(first, completed(id), 1)
  const pending = begin(first, demoChecks)
  assert.ok(demoChecks.every(({ id }) => !pending[id]?.result))
  const failed = interrupt(pending, demoChecks[0].id)
  assert.deepEqual(
    Object.values(failed).map((item) => item?.state),
    ['interrupted', ...Array(5).fill('skipped')],
  )
  assert.equal(Object.values(failed).filter((item) => item?.result?.ok).length, 0)

  const partial = interrupt(complete(pending, completed(demoChecks[0].id), 2), demoChecks[1].id)
  assert.equal(partial[demoChecks[0].id]?.result?.ok, true)
  assert.equal(partial[demoChecks[1].id]?.state, 'interrupted')
  assert.equal(partial[demoChecks[2].id]?.state, 'skipped')
  const retryOne = begin(first, [demo('native')])
  assert.equal(retryOne.native?.state, 'queued')
  assert.equal(retryOne.bridge?.result?.ok, true)
})

test('R6 · a Messages probe checks every text block and rejects whitespace-only output', () => {
  const [native, bridge] = liveChecks(['messages', 'chat-to-messages'])
  const jsonTrace = { ...trace, stream: false }
  const parts = [
    { type: 'text', text: ' ' },
    { type: 'text', text: 'OK' },
  ]
  const result = checkOutput(native, jsonTrace, [{ ...messageResponse('text'), content: parts }], true)
  assert.equal(result.ok, true)
  assert.equal(checkOutput(bridge, jsonTrace, [fixtureResponse('text')], true).ok, true)
  const blank = checkOutput(native, jsonTrace, [{ ...messageResponse('text'), content: [parts[0]] }], true)
  assert.equal(blank.ok, false)
  assert.match(blank.reason, /正文/)
  assert.doesNotMatch(blank.reason, /\bok\b/)
})

test('R6 · native SSE starts contribute text and the terminal signal must be unique and last', () => {
  const t = { ...trace, outputTokens: 26 }
  const frames = [
    { type: 'message_start' },
    { type: 'content_block_start', content_block: { type: 'text', text: '上周骑行 10,000 次，' } },
    {
      type: 'content_block_delta',
      delta: { type: 'text_delta', text: '本周骑行 12,000 次，环比增长 20%。' },
    },
    { type: 'content_block_stop' },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
    { type: 'message_stop' },
  ]
  const spec = demo('native')
  assert.equal(checkOutput(spec, t, frames, true).ok, true)
  assert.equal(checkOutput(spec, t, frames, true, true).ok, false)
  assert.equal(checkOutput(spec, t, frames.slice(0, -1), true).ok, false)
  assert.equal(checkOutput(spec, t, frames, false).ok, false)
  const stop = frames.at(-1)!
  const end = frames.at(-2)!
  const body = frames.slice(0, -2)
  for (const bad of [
    [...body, stop],
    [...body, { ...end, delta: { stop_reason: 'tool_use' } }, stop],
    [...body, end, end, stop],
    [...body, end, { type: 'content_block_stop' }, stop],
  ])
    assert.equal(checkOutput(spec, t, bad, true).ok, false)
})

test('JSON connectivity checks require a single complete text turn in the client protocol', () => {
  const t = { ...trace, stream: false }
  for (const spec of liveChecks(['messages', 'chat', 'chat-to-messages'])) {
    const native = spec.path === 'messages'
    const response = native ? messageResponse('text') : fixtureResponse('text')
    assert.equal(checkOutput(spec, t, [response], true).ok, true)
    assert.equal(checkOutput(spec, t, [response, response], true).ok, false)
    for (const reason of [undefined, 'tool_use', 'length']) {
      const bad = native
        ? { ...messageResponse('text'), stop_reason: reason }
        : { choices: [{ ...fixtureResponse('text').choices[0], finish_reason: reason }] }
      assert.equal(checkOutput(spec, t, [bad], true).ok, false)
    }
  }
})

test('Chat and bridged SSE checks require one matching finish before optional usage and DONE', () => {
  const usage = { choices: [], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } }
  for (const id of ['text', 'parallel', 'bridge']) {
    const tools = id !== 'text'
    const t = { ...trace, toolCount: tools ? 2 : 0 }
    const sample = fixtureResponse(tools ? 'parallel' : 'text').choices[0]
    const delta =
      'tool_calls' in sample.message
        ? { tool_calls: sample.message.tool_calls.map((c, index) => ({ ...c, index })) }
        : { content: sample.message.content }
    const body = { choices: [{ index: 0, delta, finish_reason: null }] }
    const terminal = (finish_reason: string) => ({ choices: [{ index: 0, delta: {}, finish_reason }] })
    const end = terminal(sample.finish_reason)
    const spec = demo(id)
    assert.equal(checkOutput(spec, t, [body, end], true).ok, true)
    assert.equal(checkOutput(spec, t, [body, end, usage], true).ok, true)
    for (const bad of [
      [body],
      [body, usage],
      [body, terminal(tools ? 'stop' : 'tool_calls')],
      [body, end, end],
      [end, body],
      [body, usage, end],
      [body, end, usage, usage],
    ])
      assert.equal(checkOutput(spec, t, bad, true).ok, false)
  }
})

test('R9 · missing arguments must produce a matching JSON error without any delivered tool', () => {
  const spec = demo('missing')
  const t = { ...trace, downstreamStatus: 502, outcome: 'invalid_tool_arguments', failedIndex: 1 }
  const error = { code: t.outcome, tool_index: 1, trace_id: t.id }
  const valid = [{ error }]
  assert.equal(checkOutput(spec, t, valid, false).ok, true)
  const choice = fixtureResponse('parallel').choices[0]
  const invalid = [
    { error: { ...error, code: 'wrong_code' } },
    { error: { ...error, tool_index: 0 } },
    { error: { ...error, trace_id: 'other' } },
    { error, choices: [{ message: choice.message }] },
    { error, choices: [{ delta: choice.message }] },
    { error, choices: [{ delta: {} }, { message: choice.message }] },
    { error, content: [{ type: 'tool_use' }] },
    { error, choices: [{ finish_reason: 'stop' }] },
    { error, choices: [{ delta: { content: 'unexpected' } }] },
  ]
  for (const bad of invalid) assert.equal(checkOutput(spec, t, [bad], false).ok, false)
  assert.equal(checkOutput(spec, t, valid, true).ok, false)
  assert.equal(checkOutput(spec, { ...t, toolCount: 1 }, valid, false).ok, false)
  assert.equal(checkOutput(spec, { ...t, failedIndex: 0 }, valid, false).ok, false)
  assert.equal(checkOutput(spec, t, [], false).ok, false)
})

test('R9 · a broken stream needs partial content followed by the right final error, no success marker', () => {
  const spec = demo('broken')
  const t = { ...trace, outcome: 'incomplete_stream' }
  const text = { choices: [{ delta: { content: 'first' } }] }
  const failure = { error: { code: t.outcome } }
  const valid = [text, failure]
  assert.equal(checkOutput(spec, t, valid, false).ok, true)
  for (const frames of [
    [failure],
    [text],
    [failure, text],
    [text, failure, failure],
    [text, { error: { code: 'untrusted-detail' } }],
    [text, { error: { code: t.outcome, tool_index: 1 } }],
    [text, { choices: [{ finish_reason: 'stop' }] }, failure],
    [text, { content_block: { type: 'tool_use' } }, failure],
  ]) {
    const result = checkOutput(spec, t, frames, false)
    assert.equal(result.ok, false)
    assert.doesNotMatch(result.reason, /untrusted-detail/)
  }
  assert.equal(checkOutput(spec, t, valid, true).ok, false)
  assert.equal(checkOutput(spec, { ...t, toolCount: 1 }, valid, false).ok, false)
})
