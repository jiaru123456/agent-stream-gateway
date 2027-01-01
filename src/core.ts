// Shared by the gateway and the offline workbench. No networking, logging or tool execution.
import { parseToolJSON } from './tool-json.ts'

type JsonObject = Record<string, any>
export type ChatRequest = {
  model: string
  messages: any[]
  stream?: boolean
  tools?: any[]
  [key: string]: any
}

export class ProtocolError extends Error {
  readonly code: string
  readonly index?: number
  constructor(code: string, index?: number) {
    super(code)
    this.name = 'ProtocolError'
    this.code = code
    if (index !== undefined) this.index = index
  }
}

const maxCalls = 8
const maxArgumentBytes = 64 * 1024
export const maxEventBytes = 256 * 1024
const maxPendingBytes = 1024 * 1024
const utf8 = new TextEncoder()
const record = (x: unknown): x is JsonObject => x !== null && typeof x === 'object' && !Array.isArray(x)
const nonempty = (s: unknown): s is string => typeof s === 'string' && !!s.trim()
const validId = (s: unknown) => nonempty(s) && s.length <= 256 && !/[\s\x00-\x1f]/.test(s)
const validName = (s: unknown) => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(s)

function check(ok: unknown, code: string, index?: number): asserts ok {
  if (!ok) throw new ProtocolError(code, index)
}

function keys(obj: JsonObject, allowed: string[], code = 'unsupported_field') {
  check(
    Object.keys(obj).every((k) => allowed.includes(k)),
    code,
  )
}

function json(raw: string, code: string, index?: number) {
  try {
    return parseToolJSON(raw)
  } catch {
    throw new ProtocolError(code, index)
  }
}

// A small, interpreted schema subset. Never compile arbitrary schemas from the caller.
function shapeMatches(type: string, value: unknown): boolean {
  if (type === 'object') return record(value)
  if (type === 'array') return Array.isArray(value)
  if (type === 'integer') return Number.isSafeInteger(value)
  if (type === 'number') return Number.isFinite(value)
  return typeof value === type
}

function validateSchema(schema: unknown, depth: number, budget: { fields: number }) {
  const code = 'invalid_tools'
  check(record(schema) && depth <= 6, code)
  const { type, description } = schema
  check(description === undefined || typeof description === 'string', code)
  if (type === 'object') {
    keys(schema, ['type', 'description', 'properties', 'required', 'additionalProperties'], code)
    const { properties = {}, required = [], additionalProperties = true } = schema
    check(record(properties) && typeof additionalProperties === 'boolean', code)
    check(
      Array.isArray(required) &&
        required.every((k) => typeof k === 'string' && Object.hasOwn(properties, k)),
      code,
    )
    check(new Set(required).size === required.length, code)
    budget.fields += Object.keys(properties).length
    check(budget.fields <= 128, code)
    for (const property of Object.values(properties)) validateSchema(property, depth + 1, budget)
  } else if (type === 'array') {
    keys(schema, ['type', 'description', 'items'], code)
    validateSchema(schema.items, depth + 1, budget)
  } else {
    keys(schema, ['type', 'description', 'enum'], code)
    check(['string', 'number', 'integer', 'boolean'].includes(type), code)
    if (schema.enum !== undefined) {
      check(
        Array.isArray(schema.enum) &&
          schema.enum.length > 0 &&
          schema.enum.length <= 128 &&
          schema.enum.every((x: unknown) => shapeMatches(type, x)),
        code,
      )
    }
  }
}

function matches(schema: JsonObject, value: unknown): boolean {
  if (!shapeMatches(schema.type, value)) return false
  if (record(value)) {
    const props = schema.properties ?? {}
    if (schema.required?.some((k: string) => !Object.hasOwn(value, k))) return false
    return Object.entries(value).every(([k, v]) =>
      Object.hasOwn(props, k) ? matches(props[k], v) : schema.additionalProperties !== false,
    )
  }
  if (Array.isArray(value)) return value.length <= 1024 && value.every((v) => matches(schema.items, v))
  return schema.enum === undefined || schema.enum.includes(value)
}

function validateHistory(messages: unknown) {
  const code = 'invalid_messages'
  check(Array.isArray(messages) && messages.length > 0, code)
  const pending = new Set<string>()
  for (const [i, m] of messages.entries()) {
    check(record(m), code)
    if (m.role === 'tool') {
      keys(m, ['role', 'content', 'tool_call_id'])
      check(typeof m.content === 'string' && pending.delete(m.tool_call_id), 'invalid_tool_results')
      continue
    }
    check(!pending.size, 'invalid_tool_results')
    if (m.role === 'assistant' && m.tool_calls != null) {
      keys(m, ['role', 'content', 'tool_calls'])
      check(m.content == null || typeof m.content === 'string', code)
      check(Array.isArray(m.tool_calls) && m.tool_calls.length && m.tool_calls.length <= maxCalls, code)
      for (const call of m.tool_calls) {
        check(record(call) && validId(call.id) && !pending.has(call.id), 'invalid_tool_results')
        keys(call, ['id', 'type', 'function'])
        check(call.type === 'function' && record(call.function) && validName(call.function.name), code)
        keys(call.function, ['name', 'arguments'])
        const raw = call.function.arguments
        check(
          typeof raw === 'string' && utf8.encode(raw).length <= maxArgumentBytes && record(json(raw, code)),
          code,
        )
        pending.add(call.id)
      }
    } else {
      keys(m, ['role', 'content'])
      check(
        typeof m.content === 'string' &&
          (m.role === 'user' ||
            m.role === 'assistant' ||
            (m.role === 'system' && i === 0 && messages.length > 1)),
        code,
      )
    }
  }
  check(!pending.size, 'invalid_tool_results')
}

export function validateChatRequest(input: unknown): ChatRequest {
  const code = 'invalid_request'
  check(record(input) && nonempty(input.model) && input.model.length <= 128, code)
  keys(input, [
    'model',
    'messages',
    'stream',
    'stream_options',
    'temperature',
    'n',
    'max_tokens',
    'max_completion_tokens',
    'tools',
    'tool_choice',
  ])
  check(input.stream === undefined || typeof input.stream === 'boolean', code)
  if (input.stream_options !== undefined) {
    check(input.stream && record(input.stream_options), code)
    keys(input.stream_options, ['include_usage'])
    check(typeof input.stream_options.include_usage === 'boolean', code)
  }
  check(input.n === undefined || input.n === 1, 'unsupported_field')
  check(
    input.temperature === undefined ||
      (Number.isFinite(input.temperature) && input.temperature >= 0 && input.temperature <= 2),
    code,
  )
  check(input.max_tokens === undefined || input.max_completion_tokens === undefined, code)
  for (const n of [input.max_tokens, input.max_completion_tokens])
    check(n === undefined || (Number.isSafeInteger(n) && n > 0), code)
  check(input.tool_choice === undefined || input.tool_choice === 'auto', 'unsupported_field')
  validateHistory(input.messages)
  if (input.tools !== undefined) {
    check(Array.isArray(input.tools) && input.tools.length <= 128, 'invalid_tools')
    const names = new Set<string>()
    const budget = { fields: 0 }
    for (const tool of input.tools) {
      check(record(tool) && tool.type === 'function' && record(tool.function), 'invalid_tools')
      keys(tool, ['type', 'function'])
      keys(tool.function, ['name', 'description', 'parameters'])
      const { name, description, parameters } = tool.function
      check(validName(name) && !names.has(name) && parameters?.type === 'object', 'invalid_tools')
      check(description === undefined || typeof description === 'string', 'invalid_tools')
      names.add(name)
      validateSchema(parameters, 1, budget)
    }
  }
  return input as ChatRequest
}

export type Packet = { index: number; fragment: string }

// Fragments are indexed within the single accepted choice. IDs bind later tool results.
class ToolBatch {
  calls = new Map<number, { id: string; name: string; raw: string; bytes: number }>()
  bytes = 0

  append(delta: unknown, onPacket?: (packet: Packet) => void) {
    const code = 'invalid_tool_call'
    check(
      record(delta) && Number.isInteger(delta.index) && delta.index >= 0 && delta.index < maxCalls,
      code,
    )
    const { index, id, type, function: fn } = delta
    check(record(fn) && (type == null || type === 'function'), code, index)
    let item = this.calls.get(index)
    if (!item) {
      check(validId(id) && validName(fn.name), code, index)
      item = { id, name: fn.name, raw: '', bytes: 0 }
      this.calls.set(index, item)
    }
    check((id == null || id === item.id) && (fn.name == null || fn.name === item.name), code, index)
    if (fn.arguments != null) {
      check(typeof fn.arguments === 'string', code, index)
      const size = utf8.encode(fn.arguments).length
      item.bytes += size
      this.bytes += size
      check(item.bytes <= maxArgumentBytes, 'size_limit', index)
      item.raw += fn.arguments
      onPacket?.({ index, fragment: fn.arguments })
    }
  }

  finish(request: ChatRequest, reason: unknown, streaming: boolean) {
    check(
      this.calls.size ? reason === 'tool_calls' : reason === 'stop' || reason === 'length',
      'invalid_finish',
    )
    const seen = new Set<string>()
    return Array.from({ length: this.calls.size }, (_, index) => {
      const item = this.calls.get(index)
      check(item && !seen.has(item.id), 'invalid_tool_call', index)
      seen.add(item.id)
      const tool = request.tools?.find((t) => t.function.name === item.name)
      check(tool, 'invalid_tool_call', index)
      const args = json(item.raw, 'invalid_tool_arguments', index)
      check(matches(tool.function.parameters, args), 'schema_mismatch', index)
      return {
        ...(streaming ? { index } : {}),
        type: 'function',
        id: item.id,
        function: { name: item.name, arguments: item.raw },
      }
    })
  }
}

function metadata(data: JsonObject, request: ChatRequest, object: string) {
  return {
    id: nonempty(data.id) ? data.id : 'chatcmpl-' + globalThis.crypto.randomUUID(),
    created: Number.isSafeInteger(data.created) ? data.created : Math.floor(Date.now() / 1000),
    object,
    model: request.model,
  }
}

function usageOf(x: unknown) {
  check(record(x), 'invalid_response')
  const { prompt_tokens, completion_tokens, total_tokens = prompt_tokens + completion_tokens } = x
  check(
    [prompt_tokens, completion_tokens, total_tokens].every((v) => Number.isSafeInteger(v) && v >= 0) &&
      total_tokens === prompt_tokens + completion_tokens,
    'invalid_response',
  )
  return { prompt_tokens, completion_tokens, total_tokens }
}

// Check the entire frame before exposing content, including a filter stop that
// arrives together with text or without a message/delta.
function checkChatRefusal(data: JsonObject) {
  const choice = data.choices?.[0]
  if (
    data.refusal ||
    choice?.refusal ||
    choice?.message?.refusal ||
    choice?.delta?.refusal ||
    choice?.finish_reason === 'content_filter'
  )
    throw new ProtocolError('refused')
}

export function parseChatResponse(input: unknown, request: ChatRequest): JsonObject {
  const code = 'invalid_response'
  check(record(input), code)
  check(!input.error, 'upstream_error')
  checkChatRefusal(input)
  check(Array.isArray(input.choices) && input.choices.length === 1, code)
  const choice = input.choices[0]
  check(record(choice) && choice.index === 0 && record(choice.message), code)
  const { role, content, tool_calls } = choice.message
  check(role === 'assistant' && (content == null || typeof content === 'string'), code)
  const batch = new ToolBatch()
  if (tool_calls != null) {
    check(Array.isArray(tool_calls), code)
    for (const [index, tool] of tool_calls.entries()) {
      check(record(tool) && tool.type === 'function', 'invalid_tool_call', index)
      batch.append({ ...tool, index })
    }
  }
  const calls = batch.finish(request, choice.finish_reason, false)
  check(calls.length || nonempty(content), 'empty_response')
  return {
    ...metadata(input, request, 'chat.completion'),
    choices: [
      {
        index: 0,
        finish_reason: choice.finish_reason,
        message: { role, content: content ?? null, ...(calls.length ? { tool_calls: calls } : {}) },
      },
    ],
    ...(input.usage != null ? { usage: usageOf(input.usage) } : {}),
  }
}

type Source = AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>
async function* bytes(source: Source) {
  if (!('getReader' in source)) {
    yield* source
    return
  }
  const reader = source.getReader()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return
      yield value
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

// SSE is line oriented, independent of HTTP chunk and UTF-8 character boundaries.
export async function* readEvents(source: Source, onBytes?: () => void) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let data: string[] = [],
    parts: string[] = []
  let size = 0,
    lastCR = false,
    event = ''
  for await (const chunk of bytes(source)) {
    // Heartbeats and partial frames are network activity, even when they emit no text.
    if (chunk.byteLength) onBytes?.()
    let offset = 0
    for (let i = 0; i < chunk.length; ++i) {
      const c = chunk[i]
      if (lastCR && c === 10) {
        lastCR = false
        offset = i + 1
        continue
      }
      lastCR = c === 13
      check(++size <= maxEventBytes, 'size_limit')
      if (!lastCR && c !== 10) continue
      try {
        parts.push(decoder.decode(chunk.subarray(offset, i)))
      } catch {
        throw new ProtocolError('invalid_event')
      }
      offset = i + 1
      const line = parts.join('')
      parts = []
      if (line === '') {
        if (event === 'error') throw new ProtocolError('upstream_error')
        if (data.length) yield { event, data: data.join('\n') }
        data = []
        event = ''
        size = 0
      } else if (line === 'data' || line.startsWith('data:')) {
        data.push(line.slice(line[5] === ' ' ? 6 : 5))
      } else if (line.startsWith('event:')) event = line.slice(6).trim()
    }
    if (offset < chunk.length) {
      try {
        parts.push(decoder.decode(chunk.subarray(offset), { stream: true }))
      } catch {
        throw new ProtocolError('invalid_event')
      }
    }
  }
}

// The cap includes the UTF-8 encoded SSE field names, separators and final blank line.
// Use the same encoding here and at the HTTP boundary.
export function eventWire(frame: JsonObject, native = false) {
  return (native ? 'event: ' + frame.type + '\n' : '') + 'data: ' + JSON.stringify(frame) + '\n\n'
}
export function fitsEvent(frame: JsonObject, native = false) {
  return utf8.encode(eventWire(frame, native)).length <= maxEventBytes
}

export function splitText(text: string) {
  let i = Math.floor(text.length / 2)
  if (/[\uD800-\uDBFF]/.test(text[i - 1]) && /[\uDC00-\uDFFF]/.test(text[i])) i++
  check(i > 0 && i < text.length, 'size_limit')
  return [text.slice(0, i), text.slice(i)]
}

// Only split a batch after all calls have passed schema and end-of-stream checks.
// A complete individual call fits the event cap because argument bytes are bounded.
export function* fitChatEvent(frame: JsonObject): Generator<JsonObject> {
  if (fitsEvent(frame)) {
    yield frame
    return
  }
  const choice = frame.choices[0]
  const { tool_calls, content } = choice.delta
  const withDelta = (delta: JsonObject) => ({ ...frame, choices: [{ ...choice, delta }] })
  if (tool_calls?.length > 1) {
    const mid = Math.floor(tool_calls.length / 2)
    yield* fitChatEvent(withDelta({ tool_calls: tool_calls.slice(0, mid) }))
    yield* fitChatEvent(withDelta({ tool_calls: tool_calls.slice(mid) }))
    return
  }
  check(typeof content === 'string', 'size_limit')
  for (const part of splitText(content)) yield* fitChatEvent(withDelta({ content: part }))
}

export type TokenUsage = ReturnType<typeof usageOf>
export type StreamObservers = {
  onBytes?: () => void
  onUsage?: (usage: TokenUsage) => void
  onUsageConflict?: () => void
}

export async function* parseChatStream(
  body: Source,
  request: ChatRequest,
  onPacket?: (packet: Packet) => void,
  observers: StreamObservers = {},
): AsyncGenerator<JsonObject> {
  const batch = new ToolBatch()
  let meta: ReturnType<typeof metadata> | undefined
  let started = false
  let upstreamId: string | undefined
  let leading = ''
  let reason: string | undefined
  let usage: TokenUsage | undefined
  let usageOnlySeen = false
  let tail = '',
    tailBytes = 0
  const make = (delta: JsonObject, finish_reason: string | null = null) => ({
    ...meta,
    choices: [{ index: 0, delta, finish_reason }],
  })

  for await (const { data: payload } of readEvents(body, observers.onBytes)) {
    if (payload === '[DONE]') {
      check(meta && reason, 'incomplete_stream')
      const calls = batch.finish(request, reason, true)
      check(started || calls.length, 'empty_response')
      if (!started) yield make({ role: 'assistant' })
      if (leading) yield* fitChatEvent(make({ content: leading }))
      if (calls.length) yield* fitChatEvent(make({ tool_calls: calls }))
      if (tail) yield* fitChatEvent(make({ content: tail }))
      yield make({}, reason)
      if (usage && request.stream_options?.include_usage) yield { ...meta, choices: [], usage }
      return
    }
    const data = json(payload, 'invalid_event')
    check(record(data), 'invalid_event')
    check(!data.error, 'upstream_error')
    checkChatRefusal(data)
    // Bind the first explicit upstream completion ID, including late and usage-only IDs.
    // The public ID remains stable even if the first chunk did not supply an ID.
    if (data.id !== undefined) {
      check(validId(data.id), 'invalid_event')
      upstreamId ??= data.id
      check(data.id === upstreamId, 'response_id_mismatch')
    }
    check(Array.isArray(data.choices) && data.choices.length <= 1, 'invalid_event')
    // A finish can carry usage inline. Only one subsequent usage-only event
    // is allowed, and it must agree with any inline final counts.
    if (
      usage &&
      data.usage != null &&
      (usageOnlySeen ||
        data.choices.length ||
        data.usage.prompt_tokens !== usage.prompt_tokens ||
        data.usage.completion_tokens !== usage.completion_tokens ||
        (data.usage.total_tokens !== undefined && data.usage.total_tokens !== usage.total_tokens))
    ) {
      observers.onUsageConflict?.()
      throw new ProtocolError('invalid_event')
    }
    if (!data.choices.length) {
      check(reason && data.usage != null, 'invalid_event')
      usageOnlySeen = true
      if (!usage) {
        usage = usageOf(data.usage)
        observers.onUsage?.(usage)
      }
      continue
    }
    const choice = data.choices[0]
    check(!reason && record(choice) && choice.index === 0 && record(choice.delta), 'invalid_event')
    if (choice.finish_reason != null) {
      check(nonempty(choice.finish_reason), 'invalid_finish')
      reason = choice.finish_reason
    }
    // Validate running counts, but never expose them as final totals.
    if (data.usage != null) {
      const reported = usageOf(data.usage)
      if (reason) {
        usage = reported
        observers.onUsage?.(usage)
      }
    }
    const { role, content, tool_calls } = choice.delta
    check(
      (role == null || role === 'assistant') && (content == null || typeof content === 'string'),
      'invalid_event',
    )
    meta ??= metadata(data, request, 'chat.completion.chunk')
    // A role-only delta must not commit the downstream status before a bad tool call.
    if (content && batch.calls.size) {
      // Text after a tool delta cannot overtake a still-unvalidated batch.
      tailBytes += utf8.encode(content).length
      tail += content
    } else if (content && !started && !nonempty(content)) {
      // Retain whitespace for a following answer, without committing an empty stream.
      leading += content
      tailBytes += utf8.encode(content).length
    } else if (content) {
      if (!started) yield make({ role: 'assistant' })
      started = true
      yield* fitChatEvent(make({ content: leading + content }))
      leading = ''
      tailBytes = 0
    }
    if (tool_calls != null) {
      check(Array.isArray(tool_calls), 'invalid_event')
      for (const call of tool_calls) batch.append(call, onPacket)
    }
    check(batch.bytes + tailBytes <= maxPendingBytes, 'size_limit')
  }
  throw new ProtocolError('incomplete_stream')
}

// Both wire protocols enforce the same tool, schema and buffering limits.
export { check, json, keys, maxPendingBytes, nonempty, record, ToolBatch, validId }
