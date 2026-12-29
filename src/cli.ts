import { isScenario, replay, scenarios } from './replay.ts'
const id = process.argv[2] ?? 'parallel'
if (!isScenario(id)) {
  console.error('用法：pnpm replay ' + scenarios.map((s) => s.id).join(' | '))
  process.exitCode = 2
} else {
  const report = await replay(id)
  console.log(JSON.stringify(report, null, 2))
  // A rejected negative fixture is an expected outcome.
  const expected = {
    parallel: 'ok',
    text: 'ok',
    missing: 'invalid_tool_arguments',
    broken: 'incomplete_stream',
  }
  if (report.code !== expected[id]) process.exitCode = 1
}
