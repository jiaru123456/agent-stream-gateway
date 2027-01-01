import { parseChatStream, ProtocolError, validateChatRequest } from './core.ts'
import { chatToMessages, parseMessagesStream, validateMessagesRequest } from './messages.ts'
import { fixtureFrames, isScenario } from './replay.ts'
import { messageFrames } from './message-fixtures.ts'
import { checkOutput, checkRequest, demoChecks, observe, streamUsage, type Snapshot } from './checks.ts'
import type { Trace } from './store.ts'

// This history is illustrative. Clicking “run” always exercises the protocol code in this tab.
const samples: Trace[] = Array.from({ length: 32 }, (_, i) => {
  const id =
    i === 3 || i === 26
      ? 'missing'
      : i === 15
        ? 'broken'
        : ['bridge', 'native', 'parallel', 'text', 'text', 'native', 'parallel'][i % 7]
  const spec = demoChecks.find((s) => s.id === id)!
  const failed = id === 'missing' || id === 'broken'
  const durationMs = [
    121, 182, 272, 113, 235, 116, 418, 227, 189, 358, 103, 172, 268, 224, 169, 389, 402, 313, 271, 125, 141,
    185, 330, 172, 148, 242, 310, 209, 171, 145, 106, 153,
  ][i]
  const toolCount = id === 'parallel' || id === 'bridge' ? 2 : 0
  return {
    id: 'sample-0000-' + String(32 - i).padStart(4, '0'),
    at: Date.now() - 1000 * (19 + i * 37),
    route: 'mock',
    path: spec.path,
    alias: 'demo-' + (id === 'native' ? 'text' : id),
    stream: true,
    upstreamStatus: 200,
    downstreamStatus: id === 'missing' ? 502 : 200,
    outcome: id === 'missing' ? 'invalid_tool_arguments' : id === 'broken' ? 'incomplete_stream' : 'ok',
    ...(id === 'missing'
      ? { failedIndex: 1 }
      : { firstMs: Math.round(durationMs * (toolCount ? 0.94 : 0.26)) }),
    toolCount,
    durationMs,
    ...(failed ? {} : { inputTokens: 20 + 2 * (i % 4), outputTokens: toolCount ? 42 : 26 }),
  }
})
// Measured parser timings must never share a percentile or a chart with seeded durations.
const measured: Trace[] = []
export function exampleTraces() {
  return samples.slice()
}

export function snapshot(): Snapshot {
  return {
    mode: 'mock',
    port: 8787,
    adminPort: 8788,
    storage: { mode: 'memory', dropped: 0 },
    models: ['demo-parallel', 'demo-missing', 'demo-broken', 'demo-text', 'demo-bridge'],
    paths: ['chat', 'messages', 'chat-to-messages'],
    limits: { rpm: 60, concurrency: 8, timeoutMs: 120000 },
    traces: measured.slice(),
    checks: demoChecks,
  }
}
async function* bytes(frames: string[]) {
  const encoder = new TextEncoder()
  for (const s of frames) {
    const data = encoder.encode(s)
    for (let i = 0; i < data.length; i += 13) yield data.subarray(i, i + 13)
  }
}
export async function check(id: string) {
  const spec = demoChecks.find((s) => s.id === id)
  if (!spec) throw Error('unknown_check')
  const request = checkRequest(spec, '')
  const start = performance.now()
  const t: Trace = {
    id: crypto.randomUUID(),
    at: Date.now(),
    route: 'mock',
    alias: request.model,
    path: spec.path,
    stream: true,
    upstreamStatus: 200,
    downstreamStatus: 200,
    outcome: 'ok',
    toolCount: 0,
    durationMs: 0,
  }
  const frames: Record<string, any>[] = []
  let done = false
  try {
    const observers = streamUsage(t)
    const chunks = isScenario(id)
      ? parseChatStream(bytes(fixtureFrames(id, true)), validateChatRequest(request), undefined, observers)
      : parseMessagesStream(
          bytes(messageFrames(id === 'bridge' ? 'parallel' : 'text')),
          id === 'bridge' ? chatToMessages(validateChatRequest(request)) : validateMessagesRequest(request),
          id === 'bridge' ? 'chat' : 'messages',
          request.model,
          { includeUsage: true, ...observers },
        )
    for await (const frame of chunks) {
      observe(t, frame, performance.now() - start)
      frames.push(frame)
    }
    done = spec.path !== 'messages' || frames.at(-1)?.type === 'message_stop'
  } catch (err) {
    if (!(err instanceof ProtocolError)) throw err
    t.outcome = err.code
    if (err.index !== undefined) t.failedIndex = err.index
    if (!frames.length) t.downstreamStatus = 502
    frames.push({
      error: {
        code: err.code,
        trace_id: t.id,
        ...(err.index === undefined ? {} : { tool_index: err.index }),
      },
    })
  }
  t.durationMs = Math.round((performance.now() - start) * 100) / 100
  measured.unshift(t)
  if (measured.length > 100) measured.pop()
  return checkOutput(spec, t, frames, done)
}
