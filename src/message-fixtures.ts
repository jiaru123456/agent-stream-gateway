import type { Scenario } from './replay.ts'

const text = ['上周骑行 10,000 次，', '本周骑行 12,000 次，', '环比增长 20%。']
const tools = ['last', 'this'].map((week) => ({
  type: 'tool_use',
  id: 'toolu_' + week,
  name: 'get_rides',
  input: { week },
}))

export function messageResponse(id: Scenario) {
  const usesTools = id === 'parallel' || id === 'missing'
  return {
    type: 'message',
    id: 'msg_demo',
    role: 'assistant',
    model: 'mock-model',
    content: usesTools ? structuredClone(tools) : [{ type: 'text', text: text.join('') }],
    stop_reason: usesTools ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 22, output_tokens: usesTools ? 42 : 26 },
  }
}
export function messageFrames(id: Scenario) {
  const frames: string[] = []
  const emit = (type: string, fields: object = {}) =>
    frames.push('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
  const m = messageResponse(id)
  emit('message_start', {
    message: { ...m, content: [], stop_reason: null, usage: { input_tokens: 22, output_tokens: 0 } },
  })
  if (m.stop_reason === 'tool_use') {
    for (const [index, tool] of tools.entries()) {
      emit('content_block_start', { index, content_block: { ...tool, input: {} } })
      const raw = JSON.stringify(tool.input)
      const chunks = id === 'missing' && index === 1 ? [raw.slice(0, 8)] : [raw.slice(0, 8), raw.slice(8)]
      for (const partial_json of chunks)
        emit('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json } })
      emit('content_block_stop', { index })
    }
  } else {
    emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    for (const s of text) {
      emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: s } })
      if (id === 'broken') return frames
    }
    emit('content_block_stop', { index: 0 })
  }
  emit('message_delta', {
    delta: { stop_reason: m.stop_reason, stop_sequence: null },
    usage: { output_tokens: m.usage.output_tokens },
  })
  emit('message_stop')
  return frames
}
