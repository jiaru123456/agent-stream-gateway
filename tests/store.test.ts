import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { createStore, type Trace } from '../src/store.ts'

function temporaryDir(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'trace-test-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

function trace(id: string, at = Date.now()): Trace {
  return {
    id,
    at,
    route: 'mock',
    stream: true,
    upstreamStatus: 200,
    downstreamStatus: 200,
    outcome: 'ok',
    durationMs: 1.5,
    toolCount: 2,
  }
}

test('memory summaries expire, sort newest first and remain isolated from callers', async () => {
  const store = createStore(null)
  const at = Date.now()
  store.put(trace('expired', at - 86_400_001))
  const source = trace('newer', at)
  store.put(source)
  store.put(trace('older', at - 100))
  source.outcome = 'mutated'
  const rows = await store.list()
  assert.deepEqual(
    rows.map((t) => t.id),
    ['newer', 'older'],
  )
  assert.equal(rows[0].outcome, 'ok')
  rows[0].id = 'mutated'
  assert.deepEqual(await store.list(1), [trace('newer', at)])
  assert.deepEqual(await store.list(0), [])
  assert.deepEqual(store.status(), { mode: 'memory', dropped: 0 })
  await store.close()
})

test('SQLite close flushes writes, reopening loads only allowlisted fields', async (t) => {
  const dir = join(temporaryDir(t), 'data')
  const file = join(dir, 'traces.sqlite')
  const store = createStore(file)
  const marker = 'synthetic-private-sentinel'
  const accepted: Trace = {
    ...trace('a'),
    alias: 'demo_v2.1-mini',
    path: 'chat-to-messages',
    firstMs: 0.75,
    inputTokens: 8,
    outputTokens: 0,
  }
  const input = {
    ...accepted,
    secret: marker,
    headers: { authorization: marker },
    prompt: marker,
    model: marker,
    messages: [{ content: marker }],
    arguments: marker,
    response: marker,
  }
  const second = { ...trace('b', input.at), outcome: 'bad_arguments', failedIndex: 1 }
  store.put(input)
  await Promise.resolve()
  store.put(second)
  await store.close()
  assert.equal(store.status().mode, 'sqlite')
  assert.deepEqual(await store.list(), [second, accepted])
  for (const f of readdirSync(dir)) assert.ok(!readFileSync(join(dir, f)).includes(marker))
  const reopened = createStore(file)
  try {
    assert.deepEqual(await reopened.list(), [second, accepted])
    assert.equal(reopened.status().mode, 'sqlite')
  } finally {
    await reopened.close()
  }
})

test('legacy migration preserves recent summaries, expires stale rows and drains immediate close', async (t) => {
  const file = join(temporaryDir(t), 'legacy.sqlite')
  const at = Date.now()
  const legacy = new DatabaseSync(file)
  try {
    legacy.exec(`CREATE TABLE traces (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, route TEXT NOT NULL,
      stream INTEGER NOT NULL, upstreamStatus INTEGER, downstreamStatus INTEGER NOT NULL,
      outcome TEXT NOT NULL, failedIndex INTEGER, toolCount INTEGER NOT NULL,
      durationMs REAL NOT NULL
    ) STRICT`)
    const add = legacy.prepare(`INSERT INTO traces VALUES (?, ?, 'mock', 1, 200, 200, 'ok', NULL, 2, 1.5)`)
    add.run('old', at - 100)
    add.run('expired', at - 86_400_001)
  } finally {
    legacy.close()
  }
  const store = createStore(file)
  const current: Trace = {
    ...trace('current', at),
    path: 'messages',
    alias: 'a'.repeat(64),
    firstMs: 0,
    inputTokens: 0,
    outputTokens: 7,
  }
  store.put(current)
  await store.close()
  assert.deepEqual(store.status(), { mode: 'sqlite', dropped: 0 })
  const verify = new DatabaseSync(file, { readOnly: true })
  try {
    assert.deepEqual(
      verify
        .prepare('SELECT id FROM traces ORDER BY at')
        .all()
        .map((r) => r.id),
      ['old', 'current'],
    )
  } finally {
    verify.close()
  }
  const reopened = createStore(file)
  try {
    assert.deepEqual(await reopened.list(), [current, trace('old', at - 100)])
    assert.equal(reopened.status().mode, 'sqlite')
  } finally {
    await reopened.close()
  }
})

test('invalid metadata is dropped before reaching the public record or SQLite', async (t) => {
  const file = join(temporaryDir(t), 'traces.sqlite')
  const store = createStore(file)
  const good: Trace = { ...trace('ok'), path: 'chat', alias: 'demo' }
  const invalid = [
    { alias: '' },
    { alias: 'x'.repeat(65) },
    { alias: 'private/model' },
    { alias: 'raw\nprompt' },
    { alias: null },
    { alias: 4 },
    { path: '/v1/messages' },
    { path: 'chat?key=x' },
    { durationMs: -1 },
    { durationMs: NaN },
    { firstMs: Infinity },
    { firstMs: -1 },
    { firstMs: '0' },
    { inputTokens: -1 },
    { inputTokens: 1.5 },
    { inputTokens: NaN },
    { outputTokens: Number.MAX_SAFE_INTEGER + 1 },
    { outputTokens: null },
    { outputTokens: 0.25 },
  ]
  store.put(good)
  for (const [i, fields] of invalid.entries()) store.put({ ...trace(String(i)), ...fields } as Trace)
  await store.close()
  assert.deepEqual(await store.list(), [good])
  assert.deepEqual(store.status(), { mode: 'sqlite', dropped: invalid.length })
  const verify = new DatabaseSync(file, { readOnly: true })
  try {
    assert.equal(verify.prepare('SELECT count(*) AS n FROM traces').get()?.n, 1)
  } finally {
    verify.close()
  }
})

test('database failure leaves summaries available without exposing error text', async (t) => {
  const store = createStore(temporaryDir(t)) // A directory is not a database file.
  const row = trace('a')
  store.put(row)
  try {
    assert.deepEqual(await store.list(), [row])
    assert.deepEqual(store.status(), { mode: 'degraded', dropped: 0 })
    store.put({ ...trace('b'), outcome: 'sensitive free text' })
    assert.equal(store.status().dropped, 1)
    assert.deepEqual(await store.list(), [row])
  } finally {
    await store.close()
  }
})

test('immediate close resolves on both empty and failed SQLite startup', async (t) => {
  const dir = temporaryDir(t)
  const empty = createStore(join(dir, 'empty.sqlite'))
  const failed = createStore(dir)
  await Promise.all([empty.close(), failed.close(), empty.close()])
  assert.equal(empty.status().mode, 'sqlite')
  assert.equal(failed.status().mode, 'degraded')
  assert.deepEqual(await empty.list(), [])
  assert.deepEqual(await failed.list(), [])
})

test('the write queue and in-memory window are bounded', async (t) => {
  const sqlite = createStore(join(temporaryDir(t), 'traces.sqlite'))
  const memory = createStore(null)
  const now = Date.now()
  for (let i = 0; i < 10_001; i++) {
    if (i < 1001) sqlite.put(trace(String(i), now))
    memory.put(trace(String(i), now))
  }
  await sqlite.close()
  assert.deepEqual(sqlite.status(), { mode: 'sqlite', dropped: 1 })
  const retained = await memory.list(20_000)
  assert.equal(retained.length, 10_000)
  assert.equal(retained.at(-1)?.id, '1')
  await memory.close()
})
