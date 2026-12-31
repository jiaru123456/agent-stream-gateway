import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import type { Config } from './config.ts'
import {
  validateChatRequest,
  parseChatStream,
  parseChatResponse,
  eventWire,
  maxEventBytes,
  ProtocolError,
  type ChatRequest,
  type StreamObservers,
  type TokenUsage,
} from './core.ts'
import { parseWireJSON, validateJSONTokens } from './tool-json.ts'
import { fixtureFrames, fixtureResponse, isScenario } from './replay.ts'
import {
  chatToMessages,
  validateMessagesRequest,
  parseMessagesResponse,
  parseMessagesStream,
  type MessageObject,
} from './messages.ts'
import { messageFrames, messageResponse } from './message-fixtures.ts'
import { attachConsole, bindProbeCancellation } from './admin.ts'
import { observe, type Snapshot } from './checks.ts'
import { createStore, type Trace } from './store.ts'

type Sender = (url: string, init: RequestInit) => Promise<Response>
class Problem extends Error {
  status: number
  code: string
  constructor(status: number, code: string) {
    super(code)
    this.status = status
    this.code = code
  }
}

function same(a: string, b: string) {
  const bytes = Buffer.from(a),
    expected = Buffer.from(b)
  return bytes.length === expected.length && timingSafeEqual(bytes, expected)
}
function failure(code: string, traceId: string, index?: number) {
  return {
    error: {
      message: code,
      type: 'gateway_error',
      code,
      trace_id: traceId,
      ...(index === undefined ? {} : { tool_index: index }),
    },
  }
}
function isNative(req: FastifyRequest) {
  return req.routeOptions.url === '/v1/messages'
}
function errorBody(req: FastifyRequest, status: number, code: string, index?: number) {
  if (!isNative(req)) return failure(code, req.id, index)
  const type =
    status === 401
      ? 'authentication_error'
      : status === 403
        ? 'permission_error'
        : status === 404
          ? 'not_found_error'
          : status === 429
            ? 'rate_limit_error'
            : status >= 500
              ? 'api_error'
              : 'invalid_request_error'
  return {
    type: 'error',
    error: { type, message: code },
    request_id: req.id,
    ...(index === undefined ? {} : { tool_index: index }),
  }
}
function protect(server: FastifyInstance, port: number, key: string, admin = false) {
  // Check raw tokens before object construction loses duplicate keys and numeric precision.
  // Retain Fastify's built-in JSON syntax and prototype protection.
  const defaultParser = server.getDefaultJsonParser('error', 'error')
  server.removeContentTypeParser('application/json')
  server.addContentTypeParser<Buffer>('application/json', { parseAs: 'buffer' }, (req, bytes, done) => {
    let raw: string
    try {
      raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      validateJSONTokens(raw)
    } catch {
      done(Object.assign(new Error('invalid_request'), { statusCode: 400 }))
      return
    }
    defaultParser(req, raw, done)
  })
  server.addHook('onRequest', async (req, reply) => {
    const host = req.headers.host
    reply.header('Cache-Control', 'no-store').header('X-Trace-Id', req.id)
    const accepted = ['127.0.0.1', 'localhost'].some((h) => host === h || host === h + ':' + port)
    const origin = req.headers.origin
    if (!accepted || (origin !== undefined && (!admin || origin !== 'http://' + host))) {
      return reply.code(403).send(errorBody(req, 403, 'local_only'))
    }
    if (admin && ['/', '/replay.html', '/healthz', '/readyz'].includes(req.routeOptions.url ?? '')) return
    const native = isNative(req)
    const valid = native
      ? same(String(req.headers['x-api-key'] ?? ''), key)
      : same(req.headers.authorization ?? '', 'Bearer ' + key)
    if (!valid) return reply.code(401).send(errorBody(req, 401, 'unauthorized'))
    if (native && req.headers['anthropic-version'] !== '2023-06-01')
      return reply.code(400).send(errorBody(req, 400, 'unsupported_version'))
  })
  server.setErrorHandler((err: unknown, req, reply) => {
    const status = (err as { statusCode?: number }).statusCode
    const code = status === 413 ? 413 : status === 415 ? 415 : status === 400 ? 400 : 500
    reply.code(code).send(errorBody(req, code, code === 500 ? 'internal_error' : 'invalid_request'))
  })
  server.setNotFoundHandler((req, reply) => reply.code(404).send(failure('not_found', req.id)))
}

function source(
  input: MessageObject,
  cfg: Config,
  messages: boolean,
  signal: AbortSignal,
  send: Sender,
): Promise<Response> {
  if (cfg.mode === 'new-api') {
    const up = cfg.upstream!
    // Only the operator's fixed destination and explicitly selected headers leave the process.
    const body: MessageObject = { ...input, model: up.model }
    if (!body.max_tokens && !body.max_completion_tokens) body.max_tokens = 2048
    return send(up.url, {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        ...(messages
          ? { 'x-api-key': up.key, 'anthropic-version': '2023-06-01' }
          : { authorization: 'Bearer ' + up.key }),
        accept: input.stream ? 'text/event-stream' : 'application/json',
      },
      body: JSON.stringify(body),
    })
  }
  const last = input.messages.at(-1)
  const hasResult = messages
    ? Array.isArray(last.content) && last.content.some((b: MessageObject) => b.type === 'tool_result')
    : last.role === 'tool'
  const hasTool = input.tools?.some(
    (t: MessageObject) => (messages ? t.name : t.function.name) === 'get_rides',
  )
  const id = input.model === 'demo-bridge' ? (hasTool ? 'parallel' : 'text') : input.model.slice(5)
  if (!isScenario(id)) throw new Problem(404, 'unknown_model')
  if ((id === 'missing' || id === 'broken') && !input.stream)
    throw new Problem(400, 'fixture_requires_stream')
  if ((id === 'parallel' || id === 'missing') && !hasResult && !hasTool)
    throw new Problem(400, 'fixture_requires_get_rides')
  const scenario = id === 'parallel' && hasResult ? 'text' : id
  if (!input.stream)
    return Promise.resolve(Response.json(messages ? messageResponse(scenario) : fixtureResponse(scenario)))
  const frames = messages
    ? messageFrames(scenario)
    : fixtureFrames(scenario, !!input.stream_options?.include_usage)
  const encoder = new TextEncoder()
  let offset = 0
  const data = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset === frames.length) return controller.close()
      await delay(14, undefined, { signal })
      controller.enqueue(encoder.encode(frames[offset++]))
    },
  })
  return Promise.resolve(new Response(data, { headers: { 'content-type': 'text/event-stream' } }))
}

async function limitedJSON(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  let size = 0
  const bytes: Uint8Array[] = []
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 1024 * 1024) throw new ProtocolError('size_limit')
      bytes.push(value)
    }
    return parseWireJSON(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(bytes)))
  } catch (e) {
    if (e instanceof ProtocolError) throw e
    throw new ProtocolError('invalid_response')
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export function createGateway(cfg: Config, send: Sender = fetch, fixture?: Snapshot['fixture']) {
  // Only the in-process settlement harness can mark the synthetic upstream.
  // Never derive this from an alias, a request header or an environment variable.
  if (
    fixture !== undefined &&
    (fixture !== 'agent-settlement-lab' ||
      send === fetch ||
      cfg.mode !== 'new-api' ||
      cfg.upstream?.url !== 'https://synthetic.invalid/v1/chat/completions')
  ) {
    throw Error('合成联调仅支持专用的本机模拟上游')
  }
  const options = {
    logger: false,
    genReqId: () => randomUUID(),
    requestIdHeader: false as const,
    bodyLimit: 1024 * 1024,
    requestTimeout: 30000,
  }
  const gateway = Fastify(options),
    admin = Fastify(options)
  const store = createStore(cfg.database)
  protect(gateway, cfg.port, cfg.key)
  protect(admin, cfg.adminPort, cfg.adminKey, true)

  admin.get('/healthz', async () => ({ ok: true }))
  admin.get('/readyz', async () => ({ ok: true, mode: cfg.mode, storage: store.status() }))
  attachConsole(admin, gateway, cfg, store, fixture)
  admin.get<{ Querystring: { limit?: string } }>('/admin/traces', async (req, reply) => {
    const limit = Number(req.query.limit ?? 20)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      return reply.code(400).send(failure('invalid_limit', req.id))
    return { data: await store.list(limit), storage: store.status() }
  })
  gateway.get('/v1/models', async () => ({
    object: 'list',
    data: cfg.models.map((id) => ({ id, object: 'model', created: 0, owned_by: 'local' })),
  }))

  const controllers = new Set<AbortController>()
  let credits = cfg.rpm,
    updated = performance.now()
  async function handle(req: FastifyRequest, reply: FastifyReply) {
    const native = isNative(req)
    const output = native ? 'messages' : 'chat'
    const start = performance.now()
    const t: Trace = {
      id: req.id,
      at: Date.now(),
      route: cfg.mode,
      stream: false,
      upstreamStatus: null,
      downstreamStatus: 500,
      outcome: 'internal_error',
      toolCount: 0,
      durationMs: 0,
    }
    const ac = new AbortController()
    const unbindProbe = bindProbeCancellation(ac)
    let timer: NodeJS.Timeout | undefined, idle: NodeJS.Timeout | undefined
    const disconnect = () => {
      if (!reply.raw.writableEnded) ac.abort('cancelled')
    }
    const pulse = () => {
      ac.signal.throwIfAborted()
      clearTimeout(idle)
      idle = setTimeout(() => ac.abort('timeout'), cfg.idle)
    }
    let usage: TokenUsage | undefined
    const observers: StreamObservers = {
      onBytes: pulse,
      onUsage(value) {
        usage = value
      },
    }
    const write = async (data: MessageObject) => {
      ac.signal.throwIfAborted()
      const encoded = eventWire(data, native)
      if (Buffer.byteLength(encoded) > maxEventBytes) throw new ProtocolError('size_limit')
      if (!reply.raw.headersSent) {
        reply.hijack()
        reply.raw.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
          'X-Trace-Id': req.id,
        })
        t.downstreamStatus = 200
      }
      if (!reply.raw.write(encoded)) await once(reply.raw, 'drain', { signal: ac.signal })
    }
    try {
      credits = Math.min(cfg.rpm, credits + ((start - updated) * cfg.rpm) / 60000)
      updated = start
      if (controllers.size >= cfg.maxInFlight || credits < 1) {
        reply.header('Retry-After', String(Math.ceil(60 / cfg.rpm)))
        throw new Problem(429, 'local_rate_limit')
      }
      credits--
      let input: MessageObject
      let messages: boolean
      let includeUsage = false
      try {
        if (native && cfg.mode === 'new-api' && cfg.egress !== 'messages')
          throw new Problem(400, 'unsupported_path')
        input = native ? validateMessagesRequest(req.body) : validateChatRequest(req.body)
        t.stream = !!input.stream
        if (!cfg.models.includes(input.model)) throw new Problem(404, 'unknown_model')
        t.alias = input.model
        messages = native || (cfg.mode === 'mock' ? t.alias === 'demo-bridge' : cfg.egress === 'messages')
        t.path = native ? 'messages' : messages ? 'chat-to-messages' : 'chat'
        includeUsage = !!input.stream_options?.include_usage
        if ((input.max_tokens ?? input.max_completion_tokens ?? 0) > 2048)
          throw new Problem(400, 'output_limit')
        if (messages && !native) input = chatToMessages(input as ChatRequest)
      } catch (e) {
        if (e instanceof ProtocolError) throw new Problem(400, e.code)
        throw e
      }
      controllers.add(ac)
      reply.raw.once('close', disconnect)
      timer = setTimeout(() => ac.abort('timeout'), cfg.timeout)
      if (input.stream) pulse()
      ac.signal.throwIfAborted()
      const upstream = await source(input, cfg, messages, ac.signal, send)
      ac.signal.throwIfAborted()
      t.upstreamStatus = upstream.status
      if (upstream.status !== 200 || !upstream.body) {
        void upstream.body?.cancel().catch(() => {})
        if (upstream.status === 429) throw new Problem(429, 'upstream_rate_limit')
        if ([401, 403].includes(upstream.status)) throw new Problem(502, 'upstream_auth')
        if ([503, 529].includes(upstream.status)) throw new Problem(503, 'upstream_busy')
        throw new Problem(502, 'upstream_rejected')
      }
      t.outcome = 'ok'
      if (!input.stream) {
        const raw = await limitedJSON(upstream.body)
        ac.signal.throwIfAborted()
        const out = messages
          ? parseMessagesResponse(raw, input, output, input.model)
          : parseChatResponse(raw, input as ChatRequest)
        observe(t, out, performance.now() - start)
        t.downstreamStatus = 200
        return reply.send(out)
      }
      if (upstream.headers.get('content-type')?.split(';')[0].toLowerCase().trim() !== 'text/event-stream')
        throw new ProtocolError('invalid_event')
      const chunks = messages
        ? parseMessagesStream(upstream.body, input, output, input.model, {
            includeUsage,
            onInputTokens(tokens) {
              t.inputTokens = tokens
            },
            ...observers,
          })
        : parseChatStream(upstream.body, input as ChatRequest, undefined, observers)
      for await (const frame of chunks) {
        await write(frame)
        observe(t, frame, performance.now() - start)
      }
      ac.signal.throwIfAborted()
      reply.raw.end(native ? '' : 'data: [DONE]\n\n')
    } catch (e) {
      const aborted = ac.signal.aborted
      const status = aborted
        ? ac.signal.reason === 'timeout'
          ? 504
          : 499
        : e instanceof Problem
          ? e.status
          : 502
      t.outcome = aborted
        ? status === 504
          ? 'timeout'
          : 'cancelled'
        : e instanceof ProtocolError || e instanceof Problem
          ? e.code
          : 'upstream_unavailable'
      if (e instanceof ProtocolError && e.index !== undefined) t.failedIndex = e.index
      const envelope = errorBody(req, status, t.outcome, t.failedIndex)
      if (!reply.raw.headersSent) t.downstreamStatus = status
      if (status === 499 || reply.raw.destroyed) {
        reply.hijack()
        reply.raw.destroy()
        return
      }
      if (!reply.raw.headersSent) return reply.code(status).send(envelope)
      // An explicit error can reach clients which would otherwise accept a silent EOF.
      if (!reply.raw.writableEnded)
        reply.raw.end((native ? 'event: error\n' : '') + 'data: ' + JSON.stringify(envelope) + '\n\n')
    } finally {
      unbindProbe()
      clearTimeout(timer)
      clearTimeout(idle)
      reply.raw.removeListener('close', disconnect)
      controllers.delete(ac)
      ac.abort('finished')
      t.durationMs = Math.round((performance.now() - start) * 100) / 100
      if (usage) {
        t.inputTokens = usage.prompt_tokens
        t.outputTokens = usage.completion_tokens
      }
      store.put(t)
    }
  }
  gateway.post('/v1/chat/completions', handle)
  gateway.post('/v1/messages', handle)
  async function close() {
    for (const ac of controllers) ac.abort('cancelled')
    await Promise.all([gateway.close(), admin.close()])
    await store.close()
  }
  return { gateway, admin, close }
}
