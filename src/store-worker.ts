import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import type { Trace } from './store.ts'

if (!parentPort) throw new Error('worker_required')
const port = parentPort
const { file, age, limit } = workerData
mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
const db = new DatabaseSync(file)
db.exec(`
  PRAGMA busy_timeout = 1000;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS traces (
    id TEXT PRIMARY KEY, at INTEGER NOT NULL, route TEXT NOT NULL,
    stream INTEGER NOT NULL, upstreamStatus INTEGER, downstreamStatus INTEGER NOT NULL,
    outcome TEXT NOT NULL, failedIndex INTEGER, toolCount INTEGER NOT NULL,
    durationMs REAL NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS traces_at ON traces(at);
`)

// Migrate earlier stores in place. NULL means "not observed", distinct from 0.
// Only these static column definitions are interpolated into SQL.
const optionalColumns = {
  alias: 'TEXT',
  path: 'TEXT',
  firstMs: 'REAL',
  inputTokens: 'INTEGER',
  outputTokens: 'INTEGER',
}
db.exec('BEGIN IMMEDIATE')
try {
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(traces)')
      .all()
      .map((c) => c.name),
  )
  for (const [name, type] of Object.entries(optionalColumns)) {
    if (!columns.has(name)) db.exec(`ALTER TABLE traces ADD COLUMN ${name} ${type}`)
  }
  db.exec('COMMIT')
} catch {
  db.exec('ROLLBACK')
  throw new Error('trace_migration_failed')
}

const expire = db.prepare('DELETE FROM traces WHERE at < ?')
const trim = db.prepare(`DELETE FROM traces WHERE rowid IN
  (SELECT rowid FROM traces ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ?)`)
const insert = db.prepare(`INSERT OR REPLACE INTO traces
  (id, at, route, stream, upstreamStatus, downstreamStatus, outcome, failedIndex, toolCount,
   durationMs, alias, path, firstMs, inputTokens, outputTokens)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)

function cleanup() {
  expire.run(Date.now() - age)
  trim.run(limit)
}

cleanup()
const rows = db
  .prepare(
    `SELECT id, at, route, stream, upstreamStatus, downstreamStatus,
      outcome, failedIndex, toolCount, durationMs, alias, path, firstMs, inputTokens, outputTokens
     FROM traces ORDER BY at, rowid`,
  )
  .all()
port.postMessage(
  rows.map((t) => ({
    ...t,
    stream: Boolean(t.stream),
    failedIndex: t.failedIndex ?? undefined,
    alias: t.alias ?? undefined,
    path: t.path ?? undefined,
    firstMs: t.firstMs ?? undefined,
    inputTokens: t.inputTokens ?? undefined,
    outputTokens: t.outputTokens ?? undefined,
  })),
)

const timer = setInterval(cleanup, 60_000)
port.on('message', (batch: Trace[] | null) => {
  if (batch === null) {
    clearInterval(timer)
    db.close()
    port.close()
    return
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const t of batch) {
      insert.run(
        t.id,
        t.at,
        t.route,
        Number(t.stream),
        t.upstreamStatus,
        t.downstreamStatus,
        t.outcome,
        t.failedIndex ?? null,
        t.toolCount,
        t.durationMs,
        t.alias ?? null,
        t.path ?? null,
        t.firstMs ?? null,
        t.inputTokens ?? null,
        t.outputTokens ?? null,
      )
    }
    cleanup()
    db.exec('COMMIT')
  } catch {
    db.exec('ROLLBACK')
    throw new Error('trace_write_failed')
  }
  port.postMessage('written')
})
