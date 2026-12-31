import { AsyncLocalStorage } from 'node:async_hooks'
import { readFile } from 'node:fs/promises'
import type { FastifyInstance } from 'fastify'
import type { TraceStore } from './store.ts'
import type { Config } from './config.ts'
import { checkOutput, checkRequest, demoChecks, liveChecks, type Path, type Snapshot } from './checks.ts'

// An injected request has no socket connected to the browser. Carry the
// browser's disconnect signal in process, scoped to that single injection.
const probeSignal = new AsyncLocalStorage<AbortSignal>()

export function bindProbeCancellation(controller: AbortController): () => void {
  const signal = probeSignal.getStore()
  if (!signal) return () => {}
  const cancel = () => controller.abort('cancelled')
  if (signal.aborted) cancel()
  else signal.addEventListener('abort', cancel, { once: true })
  return () => signal.removeEventListener('abort', cancel)
}

// The gateway emits one compact data line per event. Keep a record of every
// terminal marker, including one followed by an error or a second marker.
export function parseProbeStream(body: string, native: boolean) {
  const frames: Record<string, any>[] = []
  let done = false
  let invalidTerminal = false
  for (const line of body.split(/\r\n?|\n/)) {
    if (!line.startsWith('data:')) continue
    if (done) invalidTerminal = true
    const data = line.slice(5).trim()
    if (data === '[DONE]') {
      done = true
      if (native) invalidTerminal = true
      continue
    }
    const frame = JSON.parse(data)
    if (frame.type === 'message_stop') {
      done = true
      if (!native) invalidTerminal = true
    }
    frames.push(frame)
  }
  if (done && !/(?:\r?\n){2}$/.test(body)) invalidTerminal = true
  return { frames, done, invalidTerminal }
}

export function attachConsole(
  admin: FastifyInstance,
  gateway: FastifyInstance,
  cfg: Config,
  store: TraceStore,
  fixture?: Snapshot['fixture'],
) {
  const paths: Path[] =
    cfg.mode === 'mock'
      ? ['chat', 'messages', 'chat-to-messages']
      : cfg.egress === 'messages'
        ? ['messages', 'chat-to-messages']
        : ['chat']
  // The synthetic app only speaks its own tools protocol. No generic probes.
  const checks = fixture ? [] : cfg.mode === 'mock' ? demoChecks : liveChecks(paths)
  const attempts = new Set<string>()
  for (const [path, file] of [
    ['/', 'local/index.html'],
    ['/replay.html', 'replay.html'],
  ]) {
    admin.get(path, async (_req, reply) => {
      try {
        const page = await readFile(new URL('../dist/' + file, import.meta.url))
        return reply
          .header('X-Frame-Options', 'DENY')
          .header('Referrer-Policy', 'no-referrer')
          .header('X-Content-Type-Options', 'nosniff')
          .type('text/html; charset=utf-8')
          .send(page)
      } catch {
        return reply
          .code(503)
          .type('text/plain; charset=utf-8')
          .send('控制台尚未构建。请在项目目录执行 pnpm run build 后刷新。')
      }
    })
  }
  admin.get('/admin/routes', async () => ({
    mode: cfg.mode,
    models: cfg.models,
    protocol: cfg.egress,
    paths,
  }))
  admin.get('/admin/snapshot', async (): Promise<Snapshot> => ({
    fixture,
    mode: cfg.mode,
    port: cfg.port,
    adminPort: cfg.adminPort,
    models: cfg.models,
    paths,
    checks,
    limits: { rpm: cfg.rpm, concurrency: cfg.maxInFlight, timeoutMs: cfg.timeout },
    traces: await store.list(100),
    storage: store.status(),
  }))
  // Probe bodies are server-owned. Neither the upstream address nor a prompt is user-controlled here.
  admin.post('/admin/checks', { bodyLimit: 1024 }, async (req, reply) => {
    const body = req.body as Record<string, unknown>
    const spec = checks.find((s) => s.id === body?.id)
    if (!spec || Object.keys(body).some((k) => !['id', 'confirm', 'attempt'].includes(k)))
      return reply.code(400).send({ error: 'unknown_check' })
    if (spec.paid) {
      const id = body.attempt
      if (body.confirm !== true || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id))
        return reply.code(400).send({ error: 'confirmation_required' })
      if (attempts.has(id)) return reply.code(409).send({ error: 'duplicate_attempt' })
      if (attempts.size >= 1024) attempts.delete(attempts.values().next().value!)
      attempts.add(id)
    }
    const native = spec.path === 'messages'
    const probe = new AbortController()
    const disconnect = () => {
      if (reply.raw.writableEnded) return
      reply.hijack()
      probe.abort()
    }
    if (reply.raw.destroyed || reply.raw.closed) return disconnect()
    reply.raw.once('close', disconnect)
    try {
      const result = await probeSignal.run(
        probe.signal,
        async () =>
          await gateway.inject({
            method: 'POST',
            url: native ? '/v1/messages' : '/v1/chat/completions',
            headers: {
              host: '127.0.0.1:' + cfg.port,
              ...(native
                ? { 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01' }
                : { authorization: 'Bearer ' + cfg.key }),
            },
            payload: checkRequest(spec, cfg.models[0]),
          }),
      )
      if (probe.signal.aborted) return
      const t = await store.get(String(result.headers['x-trace-id']))
      if (probe.signal.aborted) return
      if (!t) return reply.code(503).send({ error: 'trace_unavailable' })
      const stream = String(result.headers['content-type']).startsWith('text/event-stream')
      const { frames, done, invalidTerminal } = stream
        ? parseProbeStream(result.body, native)
        : { frames: [result.json()], done: result.statusCode === 200, invalidTerminal: false }
      return checkOutput(spec, t, frames, done, invalidTerminal)
    } catch (error) {
      // Cancelling also closes the synthetic response, which rejects inject().
      if (!probe.signal.aborted) throw error
    } finally {
      reply.raw.removeListener('close', disconnect)
    }
  })
}
