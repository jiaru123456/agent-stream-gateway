import { snapshot, check } from './console-offline.ts'
import type { Snapshot, CheckResult } from './checks.ts'
export type { Trace } from './store.ts'
export type { Snapshot, CheckResult, CheckSpec, Path } from './checks.ts'

export const offline = import.meta.env.MODE === 'offline'

async function api<T>(
  route: string,
  key?: string,
  body?: object,
  signal?: AbortSignal,
  timeoutMs = 15000,
): Promise<T> {
  const timeout = AbortSignal.timeout(timeoutMs)
  const response = await fetch('/admin/' + route, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    method: body ? 'POST' : 'GET',
    cache: 'no-store',
    redirect: 'error',
    credentials: 'omit',
    headers: {
      authorization: 'Bearer ' + (key || 'local-inspect'),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (response.status === 401) throw Error('unauthorized')
  if (!response.ok) throw Error('request_failed')
  return response.json()
}
export async function getSnapshot(key?: string, signal?: AbortSignal): Promise<Snapshot> {
  return offline ? snapshot() : api<Snapshot>('snapshot', key, undefined, signal)
}
export async function runTest(
  id: string,
  key?: string,
  signal?: AbortSignal,
  timeoutMs = 120000,
): Promise<CheckResult> {
  if (offline) return check(id)
  const result = await api<CheckResult>(
    'checks',
    key,
    {
      id,
      ...(id.startsWith('probe-') ? { confirm: true, attempt: crypto.randomUUID() } : {}),
    },
    signal,
    timeoutMs + 5000,
  )
  if (
    result?.id !== id ||
    typeof result.ok !== 'boolean' ||
    typeof result.reason !== 'string' ||
    typeof result.outcome !== 'string' ||
    typeof result.traceId !== 'string' ||
    !Number.isFinite(result.durationMs)
  )
    throw Error('invalid_check_result')
  return result
}
