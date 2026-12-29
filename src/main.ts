import { readConfig } from './config.ts'
import { createGateway } from './server.ts'
import { existsSync } from 'node:fs'
import { loadEnvFile } from 'node:process'

if (existsSync('.env')) loadEnvFile('.env')
const config = readConfig()
const app = createGateway(config)
try {
  await app.gateway.listen({ port: config.port, host: '127.0.0.1' })
  await app.admin.listen({ port: config.adminPort, host: '127.0.0.1' })
  console.log('Agent Stream Gateway  /  ' + config.mode)
  console.log('API     http://127.0.0.1:' + config.port + '/v1')
  console.log('控制台  http://127.0.0.1:' + config.adminPort + '/')
  console.log('Health  http://127.0.0.1:' + config.adminPort + '/readyz')
  if (config.mode === 'mock')
    console.log('离线模式：只返回合成样例。可用 pnpm replay parallel 在命令行重放。')
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, async () => {
      await app.close()
    })
} catch (e) {
  await app.close()
  console.error(
    (e as NodeJS.ErrnoException).code === 'EADDRINUSE'
      ? '端口被占用，请更改 SB_PORT 或 SB_ADMIN_PORT。'
      : '无法启动，请检查本地端口与配置。',
  )
  process.exitCode = 1
}
