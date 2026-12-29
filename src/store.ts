import { Worker } from 'node:worker_threads'

export type Trace = {
  id: string
  at: number
  route: 'mock' | 'new-api'
  stream: boolean
  upstreamStatus: number | null
  downstreamStatus: number
  outcome: string
  failedIndex?: number
  toolCount: number
  durationMs: number
  alias?: string
  path?: 'chat' | 'messages' | 'chat-to-messages'
  firstMs?: number
  inputTokens?: number
  outputTokens?: number
}
type Mode = 'memory' | 'sqlite' | 'degraded'
export type TraceStore = {
  put(t: Trace): void
  list(limit?: number): Promise<Trace[]>
  get(id: string): Promise<Trace | undefined>
  close(): Promise<void>
  status(): { mode: Mode; dropped: number }
}

const DAY = 86_400_000
const LIMIT = 10_000
const QUEUE_LIMIT = 1_000

function validTime(ms: number) {
  return Number.isFinite(ms) && ms >= 0
}

function validCount(n: number) {
  return Number.isSafeInteger(n) && n >= 0
}

// Never pass a caller's object to the worker. Only locally generated identifiers,
// configured aliases, fixed diagnostic codes and numerical observations are allowed.
function summary(t: Trace): Trace | undefined {
  const {
    id,
    at,
    route,
    stream,
    upstreamStatus,
    downstreamStatus,
    outcome,
    failedIndex,
    toolCount,
    durationMs,
    alias,
    path,
    firstMs,
    inputTokens,
    outputTokens,
  } = t
  if (
    typeof id !== 'string' ||
    !/^[a-zA-Z0-9_.-]{1,96}$/.test(id) ||
    typeof outcome !== 'string' ||
    !/^[a-zA-Z0-9_.-]{1,64}$/.test(outcome) ||
    !validCount(at) ||
    (route !== 'mock' && route !== 'new-api') ||
    typeof stream !== 'boolean' ||
    !Number.isSafeInteger(downstreamStatus) ||
    (upstreamStatus !== null && !Number.isSafeInteger(upstreamStatus)) ||
    (failedIndex !== undefined && !validCount(failedIndex)) ||
    !validCount(toolCount) ||
    !validTime(durationMs) ||
    (alias !== undefined && (typeof alias !== 'string' || !/^[\w.-]{1,64}$/.test(alias))) ||
    (path !== undefined && path !== 'chat' && path !== 'messages' && path !== 'chat-to-messages') ||
    (firstMs !== undefined && !validTime(firstMs)) ||
    (inputTokens !== undefined && !validCount(inputTokens)) ||
    (outputTokens !== undefined && !validCount(outputTokens))
  )
    return
  return {
    id,
    at,
    route,
    stream,
    upstreamStatus,
    downstreamStatus,
    outcome,
    ...(failedIndex === undefined ? {} : { failedIndex }),
    toolCount,
    durationMs,
    ...(alias === undefined ? {} : { alias }),
    ...(path === undefined ? {} : { path }),
    ...(firstMs === undefined ? {} : { firstMs }),
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
  }
}

export function createStore(file: string | null): TraceStore {
  // Keep summaries readable during a database outage. SQLite is a write-behind
  // copy; list() waits for the initial snapshot, close() for durable writes.
  let recent: Trace[] = []
  let mode: Mode = file === null ? 'memory' : 'sqlite'
  let dropped = 0
  let worker: Worker | undefined
  let initialized = false
  let pending: Trace[] = []
  let writing = 0
  let closing = false
  let ready!: () => void, finished!: () => void
  const loaded = new Promise<void>((resolve) => {
    ready = resolve
  })
  const stopped = new Promise<void>((resolve) => {
    finished = resolve
  })

  function retain() {
    const oldest = Date.now() - DAY
    let count = Math.max(0, recent.length - LIMIT)
    while (count < recent.length && recent[count].at < oldest) count++
    if (count) recent.splice(0, count)
  }

  function flush() {
    // Even an immediate close must wait for migration and the initial snapshot.
    if (!worker || !initialized || writing) return
    if (pending.length) {
      writing = pending.length
      worker.postMessage(pending)
      pending = []
    } else if (closing) {
      worker.postMessage(null)
      worker = undefined
    }
  }

  function degrade() {
    mode = 'degraded'
    worker = undefined
    pending = []
    writing = 0
    ready()
  }

  if (file !== null) {
    try {
      worker = new Worker(new URL('./store-worker.ts', import.meta.url), {
        workerData: { file, age: DAY, limit: LIMIT },
      })
      worker.on('message', (result: Trace[] | 'written') => {
        if (result === 'written') {
          writing = 0
        } else {
          recent = [...result.map(summary).filter((t) => t !== undefined), ...recent].sort(
            (a, b) => a.at - b.at,
          )
          retain()
          initialized = true
          ready()
        }
        flush()
      })
      worker.on('error', degrade)
      worker.once('exit', (code) => {
        if (code !== 0 || !closing) degrade()
        finished()
      })
    } catch {
      degrade()
      finished()
    }
  } else {
    ready()
    finished()
  }

  return {
    put(t) {
      const row = summary(t)
      if (!row || closing || pending.length + writing >= QUEUE_LIMIT) {
        dropped++
        return
      }
      if (row.at < Date.now() - DAY) return
      // Requests may finish in a different order than they started.
      let i = recent.length
      while (i && recent[i - 1].at > row.at) i--
      recent.splice(i, 0, row)
      retain()
      if (!worker) return
      pending.push(row)
      if (!writing && pending.length === 1) queueMicrotask(flush)
    },
    async get(id) {
      await loaded
      retain()
      const row = recent.findLast((t) => t.id === id)
      return row ? { ...row } : undefined
    },
    async list(limit = 20) {
      await loaded
      retain()
      const n = Number.isFinite(limit) ? Math.min(LIMIT, Math.max(0, Math.trunc(limit))) : 20
      return n
        ? recent
            .slice(-n)
            .reverse()
            .map((row) => ({ ...row }))
        : []
    },
    status: () => ({ mode, dropped }),
    close() {
      closing = true
      flush()
      return stopped
    },
  }
}
