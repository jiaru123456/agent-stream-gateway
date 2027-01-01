import type { Trace, TraceStore } from './store.ts'
import type { TokenUsage } from './core.ts'
import { fixtureRequest, isScenario, scenarios } from './replay.ts'

export type Path = 'chat' | 'messages' | 'chat-to-messages'
export type CheckSpec = {
  id: string
  label: string
  description: string
  path: Path
  expected: string
  paid: boolean
}
export type CheckResult = {
  id: string
  ok: boolean
  reason: string
  traceId: string
  durationMs: number
  outcome: string
}
export type Snapshot = {
  fixture?: 'agent-settlement-lab'
  mode: 'mock' | 'new-api'
  port: number
  adminPort: number
  storage: ReturnType<TraceStore['status']>
  models: string[]
  paths: Path[]
  limits: { rpm: number; concurrency: number; timeoutMs: number }
  traces: Trace[]
  checks: CheckSpec[]
}

const expectations = {
  parallel: '仅交付两个完整工具调用',
  missing: '在发送前拦截第二个工具的缺失参数',
  broken: '流中返回错误，不发送完成标记',
  text: '流式正文按顺序结束',
}
export const demoChecks: CheckSpec[] = [
  ...scenarios.map((s) => ({
    id: s.id,
    label: s.title,
    description: s.description,
    path: 'chat' as const,
    expected: expectations[s.id],
    paid: false,
  })),
  {
    id: 'native',
    path: 'messages',
    label: '原生 Messages',
    description: '逐段解析原生文本事件，检查消息的开始、结束与用量。',
    expected: '收到完整正文和 message_stop',
    paid: false,
  },
  {
    id: 'bridge',
    path: 'chat-to-messages',
    label: '跨协议工具调用',
    description: '通过 Chat 发送工具定义，转换 Messages 的两个工具块并核对调用参数。',
    expected: '还原两个 Chat 工具调用并正常结束',
    paid: false,
  },
]
export function liveChecks(paths: Path[]): CheckSpec[] {
  return paths.map((path) => ({
    id: 'probe-' + path,
    path,
    label: path === 'messages' ? 'Messages 连通性' : path === 'chat' ? 'Chat 连通性' : 'Chat 转 Messages',
    description: '向已配置的上游发送一次固定文本请求，最多输出 32 个 token，可能产生费用。',
    expected: '返回完整的非空文本',
    paid: true,
  }))
}
export function checkRequest(spec: CheckSpec, model: string) {
  if (spec.paid)
    return {
      model,
      max_tokens: 32,
      stream: false,
      messages: [{ role: 'user', content: 'Reply with OK only.' }],
    }
  if (spec.id === 'native')
    return {
      model: 'demo-text',
      max_tokens: 128,
      stream: true,
      messages: [{ role: 'user', content: '请总结骑行数据。' }],
    }
  const request = fixtureRequest(isScenario(spec.id) ? spec.id : 'parallel')
  if (spec.id === 'bridge') request.model = 'demo-bridge'
  return { ...request, stream_options: { include_usage: true } }
}

type Frame = Record<string, any>

// Inspect the actual client response separately from trace counters and the HTTP status.
function responseFacts(frames: Frame[]) {
  const choices: Frame[] = frames.flatMap((f) => (Array.isArray(f.choices) ? f.choices : []))
  const messages = choices.flatMap((c) => [c.delta, c.message]).filter(Boolean)
  const calls: Frame[] = messages.flatMap((m) => m.tool_calls ?? [])
  const blocks: Frame[] = frames
    .flatMap((f) => [...(Array.isArray(f.content) ? f.content : []), f.content_block, f.delta])
    .filter(Boolean)
  const toolPayload =
    calls.length > 0 ||
    messages.some((m) => m.function_call != null) ||
    blocks.some((b) => b.type === 'tool_use' || b.type === 'input_json_delta')
  const chatText = messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('')
  const nativeText = blocks
    .filter((b) => b.type === 'text' || b.type === 'text_delta')
    .map((b) => (typeof b.text === 'string' ? b.text : ''))
    .join('')
  const errors = frames.filter((f) => f.error != null || f.type === 'error')
  const finished =
    choices.some((c) => c.finish_reason != null) ||
    frames.some((f) => f.type === 'message_stop' || f.stop_reason != null || f.delta?.stop_reason != null)
  return { calls, toolPayload, chatText, nativeText, errors, finished }
}

// A transport terminator alone does not establish that the expected turn finished.
// Inspect the normalized downstream frames independently of the gateway parser.
function validProbeEnd(spec: CheckSpec, frames: Frame[]) {
  const last = frames.at(-1)
  if (!last) return false
  if (spec.path === 'messages') {
    if (spec.paid) return frames.length === 1 && last.type === 'message' && last.stop_reason === 'end_turn'
    const end = frames.at(-2)
    return (
      frames[0].type === 'message_start' &&
      last.type === 'message_stop' &&
      end?.type === 'message_delta' &&
      end.delta?.stop_reason === 'end_turn' &&
      frames.slice(1, -2).every((f) => f.type?.startsWith('content_block_'))
    )
  }

  const reason = spec.id === 'parallel' || spec.id === 'bridge' ? 'tool_calls' : 'stop'
  if (spec.paid) {
    const choice = last.choices?.[0]
    return (
      frames.length === 1 &&
      last.choices?.length === 1 &&
      choice?.index === 0 &&
      choice?.message?.role === 'assistant' &&
      choice.finish_reason === reason
    )
  }
  // A Chat stream can have a single usage-only frame after its final choice.
  const end = frames.length - (last.choices?.length === 0 && last.usage != null ? 2 : 1)
  return (
    end >= 0 &&
    frames.slice(0, end + 1).every((frame, i) => {
      const choice = frame.choices?.[0]
      return (
        frame.choices?.length === 1 &&
        choice?.index === 0 &&
        choice.delta != null &&
        (i === end ? choice.finish_reason === reason : choice.finish_reason == null)
      )
    })
  )
}

/** Each failure message is local. Never copy upstream text, arguments or raw errors into a check result. */
export function checkOutput(
  spec: CheckSpec,
  t: Trace,
  frames: Frame[],
  done: boolean,
  invalidTerminal = false,
): CheckResult {
  const { calls, toolPayload, chatText, nativeText, errors, finished } = responseFacts(frames)
  const text = spec.path === 'messages' ? nativeText : chatText
  function result(failure?: string): CheckResult {
    return {
      id: spec.id,
      traceId: t.id,
      ok: !failure,
      outcome: t.outcome,
      durationMs: t.durationMs,
      reason: failure ?? spec.expected,
    }
  }

  if (invalidTerminal) return result('响应的结束标记重复或顺序错误')
  if (spec.id === 'missing' || spec.id === 'broken') {
    const missing = spec.id === 'missing'
    const code = missing ? 'invalid_tool_arguments' : 'incomplete_stream'
    const index = missing ? 1 : undefined
    if (done || finished) return result('异常响应中出现了正常结束标记')
    if (toolPayload || t.toolCount !== 0) return result('异常响应不应交付工具或参数片段')
    if (t.downstreamStatus !== (missing ? 502 : 200) || t.outcome !== code || t.failedIndex !== index)
      return result('请求摘要与预期的故障类型或索引不符')
    const error = errors[0]?.error
    if (
      errors.length !== 1 ||
      errors[0] !== frames.at(-1) ||
      error?.code !== code ||
      error?.tool_index !== index ||
      (error.trace_id !== undefined && error.trace_id !== t.id)
    )
      return result('响应缺少预期的错误码、错误位置或关联标识')
    if (missing && (frames.length !== 1 || chatText || nativeText))
      return result('工具校验失败前不应发送正文或流式事件')
    if (!missing && !chatText.trim()) return result('中断前未收到预期的部分正文')
    return result()
  }

  if (t.outcome !== 'ok' || t.downstreamStatus !== 200 || errors.length)
    return result('网关未完整交付响应，请查看请求详情')
  if (!done) return result('缺少正常结束标记')
  const expectsStream = !spec.paid
  if (t.stream !== expectsStream || !validProbeEnd(spec, frames))
    return result('响应格式、结束原因或结束位置与用例不符')
  if (spec.id === 'parallel' || spec.id === 'bridge') {
    if (
      t.toolCount !== 2 ||
      calls.length !== 2 ||
      !calls.every(
        (c, i) =>
          c?.index === i &&
          typeof c.id === 'string' &&
          c.id.length > 0 &&
          c.function?.name === 'get_rides' &&
          c.function.arguments === JSON.stringify({ week: i === 0 ? 'last' : 'this' }),
      ) ||
      calls[0].id === calls[1].id
    )
      return result('工具调用数、调用 ID、参数或顺序不符')
  } else {
    if (toolPayload || t.toolCount !== 0) return result('文本响应中出现了未预期的工具调用')
    if (!text.trim()) return result('未收到非空正文')
    if (!spec.paid && text !== '上周骑行 10,000 次，本周骑行 12,000 次，环比增长 20%。')
      return result('正文内容或顺序与样例不符')
    if (spec.id === 'native' && t.outputTokens !== 26) return result('Messages 输出用量不符')
  }
  return result()
}

// Read streaming usage at the parser, even if tool validation later blocks
// delivery or the client did not request a downstream usage frame.
export function streamUsage(t: Trace) {
  return {
    onInputTokens(tokens: number) {
      t.inputTokens = tokens
    },
    onUsage(usage: TokenUsage) {
      t.inputTokens = usage.prompt_tokens
      t.outputTokens = usage.completion_tokens
    },
    onUsageConflict() {
      delete t.inputTokens
      delete t.outputTokens
    },
  }
}

export function observe(t: Trace, frame: Record<string, any>, elapsed: number) {
  t.firstMs ??= Math.round(elapsed * 100) / 100
  const choice = frame.choices?.[0]
  const stop = choice?.finish_reason ?? frame.stop_reason ?? frame.delta?.stop_reason
  if (stop === 'length' || stop === 'max_tokens') t.outcome = 'truncated'
  t.toolCount +=
    choice?.delta?.tool_calls?.length ??
    choice?.message?.tool_calls?.length ??
    frame.content?.filter((b: any) => b.type === 'tool_use').length ??
    (frame.content_block?.type === 'tool_use' ? 1 : 0)
  if (t.stream) return
  const usage = frame.usage
  const input =
    usage?.input_tokens === undefined
      ? usage?.prompt_tokens
      : usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0)
  const output = usage?.output_tokens ?? usage?.completion_tokens
  if (Number.isSafeInteger(input) && input >= 0) t.inputTokens = input
  if (Number.isSafeInteger(output) && output >= 0) t.outputTokens = output
}
