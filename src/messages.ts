// Messages is an upstream wire format. Only fixed, validated fields cross a protocol boundary.
import {
  check,
  fitChatEvent,
  fitsEvent,
  splitText,
  json,
  keys,
  maxPendingBytes,
  nonempty,
  ProtocolError,
  readEvents,
  record,
  ToolBatch,
  validId,
  validateChatRequest,
  type ChatRequest,
  type StreamObservers,
} from './core.ts'
import { validateToolValue } from './tool-json.ts'

export type MessageObject = Record<string, any>
type Output = 'chat' | 'messages'
const utf8 = new TextEncoder()

function inputJSON(value: unknown, code: string) {
  check(record(value), code)
  try {
    validateToolValue(value)
    return JSON.stringify(value)
  } catch {
    throw new ProtocolError(code)
  }
}

function textBlock(value: unknown): string {
  check(record(value) && value.type === 'text', 'unsupported_field')
  keys(value, ['type', 'text'])
  check(typeof value.text === 'string', 'invalid_messages')
  return value.text
}

function textContent(value: unknown) {
  if (typeof value === 'string') return value
  check(Array.isArray(value) && value.length, 'invalid_messages')
  return value.map(textBlock).join('')
}

function toolsForChat(request: MessageObject) {
  if (request.tools === undefined) return undefined
  check(Array.isArray(request.tools), 'invalid_tools')
  return request.tools.map((t: unknown) => {
    check(record(t), 'invalid_tools')
    keys(t, ['name', 'description', 'input_schema'])
    return {
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    }
  })
}

// Validate native history using the same ID pairing rules as Chat. This projection
// is for validation only; the original blocks, ordering and is_error stay intact.
function historyForValidation(messages: unknown) {
  check(Array.isArray(messages) && messages[0]?.role === 'user', 'invalid_messages')
  const history: MessageObject[] = []
  for (const [i, message] of messages.entries()) {
    check(record(message), 'invalid_messages')
    keys(message, ['role', 'content'])
    const { role, content } = message
    check(role === 'user' || role === 'assistant', 'invalid_messages')
    if (typeof content === 'string') {
      history.push({ role, content })
      continue
    }
    check(Array.isArray(content) && content.length, 'invalid_messages')
    const calls = []
    const texts = []
    for (const block of content) {
      check(record(block), 'invalid_messages')
      if (role === 'assistant' && block.type === 'tool_use') {
        keys(block, ['type', 'name', 'id', 'input'])
        calls.push({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: inputJSON(block.input, 'invalid_messages') },
        })
      } else if (role === 'user' && block.type === 'tool_result') {
        keys(block, ['type', 'tool_use_id', 'content', 'is_error'])
        check(messages[i - 1]?.role === 'assistant' && !texts.length, 'invalid_tool_results')
        check(block.is_error === undefined || typeof block.is_error === 'boolean', 'invalid_tool_results')
        history.push({ role: 'tool', tool_call_id: block.tool_use_id, content: textContent(block.content) })
      } else {
        texts.push(textBlock(block))
      }
    }
    if (calls.length || texts.length) {
      history.push({ role, content: texts.join(''), ...(calls.length ? { tool_calls: calls } : {}) })
    }
  }
  return history
}

export function validateMessagesRequest(input: unknown): MessageObject {
  check(record(input) && Number.isSafeInteger(input.max_tokens) && input.max_tokens > 0, 'invalid_request')
  keys(input, [
    'model',
    'messages',
    'system',
    'max_tokens',
    'stream',
    'temperature',
    'tools',
    'tool_choice',
  ])
  if (input.system !== undefined) textContent(input.system)
  if (input.tool_choice !== undefined) {
    check(record(input.tool_choice) && input.tool_choice.type === 'auto', 'unsupported_field')
    keys(input.tool_choice, ['type'])
  }
  check(
    input.temperature === undefined || (Number.isFinite(input.temperature) && input.temperature <= 1),
    'invalid_request',
  )
  validateChatRequest({
    model: input.model,
    messages: historyForValidation(input.messages),
    stream: input.stream,
    temperature: input.temperature,
    max_tokens: input.max_tokens,
    tools: toolsForChat(input),
  })
  return input
}

export function chatToMessages(input: ChatRequest): MessageObject {
  validateChatRequest(input)
  check(input.max_completion_tokens === undefined && !(input.temperature > 1), 'unsupported_field')
  const messages: MessageObject[] = []
  const request: MessageObject = { model: input.model, max_tokens: input.max_tokens ?? 2048, messages }
  if (input.stream !== undefined) request.stream = input.stream
  if (input.temperature !== undefined) request.temperature = input.temperature
  if (input.tools) {
    request.tools = input.tools.map(({ function: { name, description, parameters } }) => ({
      name,
      ...(description === undefined ? {} : { description }),
      input_schema: parameters,
    }))
  }
  if (input.tool_choice) request.tool_choice = { type: 'auto' }
  for (const { role, content, tool_calls, tool_call_id } of input.messages) {
    if (role === 'system') request.system = content
    else if (role === 'tool') {
      // Consecutive tool replies share one user turn, even when they arrive out of order.
      if (messages.at(-1)?.role !== 'user') messages.push({ role: 'user', content: [] })
      messages.at(-1)!.content.push({ type: 'tool_result', tool_use_id: tool_call_id, content })
    } else if (tool_calls) {
      const blocks: MessageObject[] = content ? [{ type: 'text', text: content }] : []
      for (const call of tool_calls) {
        blocks.push({
          type: 'tool_use',
          id: call.id,
          name: call.function.name,
          input: json(call.function.arguments, 'invalid_tool_arguments'),
        })
      }
      messages.push({ role, content: blocks })
    } else messages.push({ role, content })
  }
  check(messages[0]?.role === 'user', 'invalid_messages')
  return request
}

function usageOf(input: unknown, partial = false): MessageObject {
  check(record(input), 'invalid_response')
  const out: MessageObject = {}
  for (const key of [
    'input_tokens',
    'output_tokens',
    'cache_creation_input_tokens',
    'cache_read_input_tokens',
  ]) {
    const value = input[key]
    if (value == null && (key.startsWith('cache_') || (partial && key === 'input_tokens'))) continue
    check(Number.isSafeInteger(value) && value >= 0, 'invalid_response')
    out[key] = value
  }
  return out
}

function chatUsage(usage: MessageObject) {
  const prompt_tokens =
    usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0)
  const completion_tokens = usage.output_tokens
  const total_tokens = prompt_tokens + completion_tokens
  check(Number.isSafeInteger(total_tokens), 'invalid_response')
  return { prompt_tokens, completion_tokens, total_tokens }
}

function checkMessagesRefusal(value: unknown) {
  if (record(value) && (value.refusal || value.stop_reason === 'refusal')) {
    throw new ProtocolError('refused')
  }
}

function envelope(raw: unknown, alias: string) {
  check(record(raw), 'invalid_response')
  check(raw.type !== 'error' && !raw.error, 'upstream_error')
  checkMessagesRefusal(raw)
  check(
    raw.type === 'message' &&
      validId(raw.id) &&
      nonempty(raw.model) &&
      raw.role === 'assistant' &&
      Array.isArray(raw.content),
    'invalid_response',
  )
  return { id: raw.id, type: 'message', model: alias, role: 'assistant', usage: usageOf(raw.usage) }
}

function finishReason(stop: MessageObject) {
  check(stop.stop_sequence == null, 'invalid_finish')
  if (stop.stop_reason === 'end_turn') return 'stop'
  if (stop.stop_reason === 'max_tokens') return 'length'
  if (stop.stop_reason === 'tool_use') return 'tool_calls'
  throw new ProtocolError('invalid_finish')
}

function toolRequest(request: MessageObject): ChatRequest {
  return { model: request.model, messages: request.messages, tools: toolsForChat(request) }
}

function addTool(batch: ToolBatch, block: MessageObject, streaming: boolean) {
  const index = batch.calls.size
  check(record(block.input), 'invalid_tool_arguments', index)
  if (streaming) check(!Object.keys(block.input).length, 'invalid_tool_arguments', index)
  batch.append({
    index,
    id: block.id,
    type: 'function',
    function: {
      name: block.name,
      arguments: streaming ? '' : inputJSON(block.input, 'invalid_tool_arguments'),
    },
  })
  return { type: 'tool_use', id: block.id, name: block.name, input: block.input }
}

export function parseMessagesResponse(
  raw: unknown,
  request: MessageObject,
  output: Output,
  alias: string,
): MessageObject {
  const meta = envelope(raw, alias)
  check(record(raw), 'invalid_response')
  const reason = finishReason(raw)
  const batch = new ToolBatch()
  const texts: string[] = []
  const content = raw.content.map((block: unknown) => {
    check(record(block), 'invalid_response')
    checkMessagesRefusal(block)
    if (block.type === 'tool_use') return addTool(batch, block, false)
    check(block.type === 'text' && typeof block.text === 'string', 'invalid_response')
    texts.push(block.text)
    return { type: 'text', text: block.text }
  })
  const calls = batch.finish(toolRequest(request), reason, false)
  check(calls.length || texts.some(nonempty), 'empty_response')
  if (output === 'messages') {
    return { ...meta, content, stop_reason: raw.stop_reason, stop_sequence: null }
  }
  const message = {
    role: 'assistant',
    content: texts.length ? texts.join('') : null,
    ...(calls.length ? { tool_calls: calls } : {}),
  }
  return {
    id: meta.id,
    model: alias,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    choices: [{ index: 0, message, finish_reason: reason }],
    usage: chatUsage(meta.usage),
  }
}

// Chat has no text block boundaries. Keep adjacent calls together but do not
// move text across them. The validated batch is available only on the final flush.
function* chatFrames(
  frames: MessageObject[],
  meta: MessageObject,
  calls: MessageObject[],
  usage?: MessageObject,
) {
  const chunk = (delta: MessageObject, finish_reason: string | null = null) => ({
    ...meta,
    choices: [{ index: 0, delta, finish_reason }],
  })
  let offset = 0,
    count = 0
  for (const frame of frames) {
    if (frame.type === 'message_start') yield chunk({ role: 'assistant' })
    if (frame.content_block?.type === 'tool_use') count++
    const content = frame.delta?.text ?? frame.content_block?.text
    if (count && (content || frame.type === 'message_delta')) {
      yield* fitChatEvent(chunk({ tool_calls: calls.slice(offset, offset + count) }))
      offset += count
      count = 0
    }
    if (content) yield* fitChatEvent(chunk({ content }))
    if (frame.type === 'message_delta') yield chunk({}, finishReason(frame.delta))
    if (frame.type === 'message_stop' && usage) yield { ...meta, choices: [], usage }
  }
}

// A data-only upstream event may need extra bytes for the native SSE event name.
// Keep block indexes and preserve partial JSON as a stream of string fragments.
function* fitNativeEvent(frame: MessageObject): Generator<MessageObject> {
  if (fitsEvent(frame, true)) {
    yield frame
    return
  }
  if (frame.type === 'content_block_start' && frame.content_block.type === 'text') {
    yield { ...frame, content_block: { type: 'text', text: '' } }
    yield* fitNativeEvent({
      type: 'content_block_delta',
      index: frame.index,
      delta: { type: 'text_delta', text: frame.content_block.text },
    })
    return
  }
  check(frame.type === 'content_block_delta', 'size_limit')
  const key = frame.delta.type === 'text_delta' ? 'text' : 'partial_json'
  for (const part of splitText(frame.delta[key]))
    yield* fitNativeEvent({ ...frame, delta: { ...frame.delta, [key]: part } })
}

export async function* parseMessagesStream(
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  request: MessageObject,
  output: Output,
  alias: string,
  options: StreamObservers & {
    includeUsage?: boolean
    onProgress?: () => void
    onInputTokens?: (tokens: number) => void
  } = {},
): AsyncGenerator<MessageObject> {
  const batch = new ToolBatch()
  const chatMeta: MessageObject = {
    model: alias,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
  }
  let start: ReturnType<typeof envelope> | undefined
  let end: MessageObject | undefined
  let open: 'text' | 'tool_use' | undefined
  let index = 0
  let pending: MessageObject[] = []
  let pendingBytes = 0
  let textStarted = false
  let calls: MessageObject[] = []
  let usage: MessageObject | undefined

  for await (const { event, data } of readEvents(body, options.onBytes)) {
    const value = json(data, 'invalid_event')
    check(record(value), 'invalid_event')
    const { type } = value
    check(type !== 'error' && !value.error, 'upstream_error')
    // A refusal may terminate an otherwise empty response with no content blocks.
    checkMessagesRefusal(value)
    checkMessagesRefusal(value.delta)
    checkMessagesRefusal(value.content_block)
    check(!event || event === type, 'invalid_event')
    if (type === 'ping') continue
    let frame: MessageObject
    if (!start) {
      check(type === 'message_start', 'invalid_event')
      const m = value.message
      start = envelope(m, alias)
      check(!m.content.length && m.stop_reason === null && m.stop_sequence == null, 'invalid_event')
      // Preserve the reported input even when the stream ends before any client
      // frame. Only message_delta can supply the cumulative output count.
      options.onInputTokens?.(chatUsage(start.usage).prompt_tokens)
      frame = { type, message: { ...start, content: [], stop_reason: null, stop_sequence: null } }
      chatMeta.id = start.id
    } else if (end) {
      if (type === 'message_delta') options.onUsageConflict?.()
      check(type === 'message_stop', 'invalid_event')
      calls = batch.finish(toolRequest(request), finishReason(end.delta), true)
      check(textStarted || calls.length, 'empty_response')
      frame = { type }
    } else if (type === 'message_delta') {
      check(!open && record(value.delta), 'invalid_event')
      finishReason(value.delta)
      frame = end = {
        type,
        delta: { stop_reason: value.delta.stop_reason, stop_sequence: null },
        usage: usageOf(value.usage, true),
      }
      const normalized = chatUsage({ ...start.usage, ...end.usage })
      options.onUsage?.(normalized)
      if (output === 'chat' && options.includeUsage) usage = normalized
    } else {
      check(value.index === index, 'invalid_event')
      if (type === 'content_block_start') {
        const block = value.content_block
        check(!open && record(block), 'invalid_event')
        if (block.type === 'tool_use') {
          open = 'tool_use'
          frame = { type, index, content_block: addTool(batch, block, true) }
        } else {
          check(block.type === 'text' && typeof block.text === 'string', 'invalid_event')
          open = 'text'
          frame = { type, index, content_block: { type: 'text', text: block.text } }
          if (nonempty(block.text)) textStarted = true
        }
      } else if (type === 'content_block_delta') {
        const delta = value.delta
        check(open && record(delta), 'invalid_event')
        if (open === 'tool_use') {
          check(
            delta.type === 'input_json_delta' && typeof delta.partial_json === 'string',
            'invalid_event',
          )
          batch.append({ index: batch.calls.size - 1, function: { arguments: delta.partial_json } })
          frame = { type, index, delta: { type: delta.type, partial_json: delta.partial_json } }
        } else {
          check(delta.type === 'text_delta' && typeof delta.text === 'string', 'invalid_event')
          frame = { type, index, delta: { type: delta.type, text: delta.text } }
          if (nonempty(delta.text)) textStarted = true
        }
      } else {
        check(type === 'content_block_stop' && open, 'invalid_event')
        if (open === 'tool_use') {
          const slot = batch.calls.size - 1
          // The empty object in a tool_use start is the entire input for a no-argument tool.
          if (!batch.calls.get(slot)!.raw) batch.append({ index: slot, function: { arguments: '{}' } })
        }
        frame = { type, index }
        index++
        open = undefined
      }
    }

    options.onProgress?.()
    // Hold the initial envelope (until real text), then everything from the
    // first tool onward. A missing message_stop cannot leak a valid sibling.
    pendingBytes += utf8.encode(data).length
    check(pendingBytes <= maxPendingBytes, 'size_limit')
    pending.push(frame)
    if (type === 'message_stop' || (!end && textStarted && !batch.calls.size)) {
      if (output === 'messages') {
        for (const item of pending) yield* fitNativeEvent(item)
      } else yield* chatFrames(pending, chatMeta, calls, usage)
      pending = []
      pendingBytes = 0
    }
    if (type === 'message_stop') return
  }
  throw new ProtocolError('incomplete_stream')
}
