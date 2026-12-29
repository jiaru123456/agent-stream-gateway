/** Only synthetic, public inputs are allowed in this file: it is bundled into the offline page. */
import { parseChatStream, ProtocolError, validateChatRequest, type ChatRequest } from './core.ts'

export const scenarios = [
  {
    id: 'parallel',
    title: '并行调用',
    description: '两次同名查询交错返回，按调用序号分别还原上周和本周的参数。',
  },
  {
    id: 'missing',
    title: '参数缺片',
    description: '移除本周查询的最后一个参数片段，检查网关能否拦截整轮调用。',
  },
  {
    id: 'broken',
    title: '流式中断',
    description: '先收到部分正文，随后连接关闭，检查客户端是否能识别未完成的响应。',
  },
  { id: 'text', title: '文本对话', description: '逐段接收完整的骑行周报，核对正文顺序和结束事件。' },
] as const
export type Scenario = (typeof scenarios)[number]['id']
export type ReplayResult = {
  id: string
  ok: boolean
  upstreamStatus: number
  downstreamStatus: number
  code: string
  failedIndex?: number
  fragments: { index: number; fragment: string }[]
  calls: { index: number; id: string; name: string; arguments: string }[]
  text: string
  events: string[]
  durationMs: number
}

export function isScenario(id: string): id is Scenario {
  return scenarios.some((item) => item.id === id)
}

export function fixtureRequest(id: Scenario): ChatRequest {
  const tool = {
    type: 'function',
    function: {
      name: 'get_rides',
      description: '按周查询骑行次数',
      parameters: {
        type: 'object',
        properties: { week: { type: 'string', enum: ['last', 'this'] } },
        required: ['week'],
        additionalProperties: false,
      },
    },
  }
  return {
    model: 'demo-' + id,
    stream: true,
    messages: [{ role: 'user', content: '请对比上周和本周的骑行次数。' }],
    ...(id === 'parallel' || id === 'missing' ? { tools: [tool] } : {}),
  }
}

const segments = ['上周骑行 10,000 次，', '本周骑行 12,000 次，', '环比增长 20%。']
const calls = [
  { id: 'call_last', type: 'function', function: { name: 'get_rides', arguments: '{"week":"last"}' } },
  { id: 'call_this', type: 'function', function: { name: 'get_rides', arguments: '{"week":"this"}' } },
]

const meta = { id: 'chatcmpl-demo', model: 'mock-model', created: 1700000000 }
export function fixtureResponse(id: Scenario) {
  if (id === 'missing' || id === 'broken') throw new Error('stream_only')
  return {
    ...meta,
    object: 'chat.completion',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          ...(id === 'parallel'
            ? { content: null, tool_calls: structuredClone(calls) }
            : { content: segments.join('') }),
        },
        finish_reason: id === 'parallel' ? 'tool_calls' : 'stop',
      },
    ],
  }
}

export function fixtureFrames(id: Scenario, includeUsage = false): string[] {
  const frames: string[] = []
  function emit(delta: object, finish_reason: string | null = null) {
    const chunk = {
      ...meta,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }],
    }
    frames.push('data: ' + JSON.stringify(chunk) + '\r\n\r\n')
  }
  emit({ role: 'assistant' })
  if (id === 'text' || id === 'broken') {
    emit({ content: segments[0] })
    if (id === 'broken') return frames
    for (const content of segments.slice(1)) emit({ content })
    emit({}, 'stop')
  } else {
    calls.forEach((item, index) =>
      emit({
        tool_calls: [
          {
            index,
            id: item.id,
            type: 'function',
            function: { name: item.function.name, arguments: '{"week":' },
          },
        ],
      }),
    )
    emit({ tool_calls: [{ index: 0, function: { arguments: '"last"}' } }] })
    if (id !== 'missing') emit({ tool_calls: [{ index: 1, function: { arguments: '"this"}' } }] })
    emit({}, 'tool_calls')
  }
  if (includeUsage)
    frames.push(
      'data: ' +
        JSON.stringify({
          ...meta,
          object: 'chat.completion.chunk',
          choices: [],
          usage: { prompt_tokens: 20, completion_tokens: 24, total_tokens: 44 },
        }) +
        '\n\n',
    )
  frames.push('data: [DONE]\n\n')
  return frames
}

export async function* fixtureBytes(id: Scenario) {
  const encoder = new TextEncoder()
  for (const packet of fixtureFrames(id)) {
    const data = encoder.encode(packet)
    // Split on byte boundaries on purpose. A single network chunk need not be a complete character.
    for (let j = 0; j < data.length; j += 11) yield data.subarray(j, j + 11)
  }
}

export async function replay(id: string): Promise<ReplayResult> {
  if (!isScenario(id)) throw new Error('未知样例')
  const start = performance.now()
  const req = validateChatRequest(fixtureRequest(id))
  const r: ReplayResult = {
    id,
    ok: false,
    upstreamStatus: 200,
    downstreamStatus: 200,
    code: 'ok',
    fragments: [],
    calls: [],
    text: '',
    events: ['上游响应 200'],
    durationMs: 0,
  }
  try {
    for await (const chunk of parseChatStream(fixtureBytes(id), req, (packet) =>
      r.fragments.push(packet),
    )) {
      const delta = chunk.choices?.[0]?.delta
      if (delta?.content) r.text += delta.content
      for (const t of delta?.tool_calls ?? [])
        r.calls.push({ index: t.index, id: t.id, name: t.function.name, arguments: t.function.arguments })
    }
    r.ok = true
  } catch (err) {
    if (!(err instanceof ProtocolError)) throw err
    r.code = err.code
    if (err.index !== undefined) r.failedIndex = err.index
    r.downstreamStatus = r.text ? 200 : 502
  }
  if (r.fragments.length) r.events.push('按序号归组 ' + r.fragments.length + ' 个参数片段')
  if (r.text) r.events.push('已向客户端发送正文')
  if (!r.ok) r.events.push(r.text ? '未收到结束事件，响应不完整' : '参数校验失败，拦截整轮调用')
  else if (r.calls.length) r.events.push('校验通过，交付 ' + r.calls.length + ' 个工具调用')
  else r.events.push('已收到正常结束事件')
  r.durationMs = Math.round((performance.now() - start) * 100) / 100
  return r
}
