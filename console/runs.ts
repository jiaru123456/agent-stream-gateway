import type { CheckResult, CheckSpec } from '../src/checks.ts'

type Run =
  | { state: 'complete'; result: CheckResult; at: number }
  | { state: 'queued' | 'interrupted' | 'skipped'; result?: undefined }
export type Runs = Record<string, Run | undefined>

// Retain unrelated single-case results, but invalidate every rerun before the first request leaves.
export function begin(runs: Runs, specs: CheckSpec[]): Runs {
  const next = { ...runs }
  for (const spec of specs) next[spec.id] = { state: 'queued' }
  return next
}
export function complete(runs: Runs, result: CheckResult, at: number): Runs {
  return { ...runs, [result.id]: { state: 'complete', result, at } }
}
export function interrupt(runs: Runs, id: string): Runs {
  const next = { ...runs }
  for (const [key, run] of Object.entries(runs)) {
    if (run?.state === 'queued') next[key] = { state: key === id ? 'interrupted' : 'skipped' }
  }
  return next
}
