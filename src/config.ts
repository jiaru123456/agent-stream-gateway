import { scenarios } from './replay.ts'

export type Config = {
  mode: 'mock' | 'new-api'
  key: string
  adminKey: string
  port: number
  adminPort: number
  database: string | null
  models: string[]
  egress: 'chat' | 'messages'
  upstream?: { url: string; key: string; model: string }
  timeout: number
  idle: number
  maxInFlight: number
  rpm: number
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const mode = env.SB_MODE ?? 'mock'
  if (mode !== 'new-api' && mode !== 'mock') throw Error('SB_MODE 必须为 mock 或 new-api')
  const positive = (field: string, fallback: number, max: number) => {
    const value = Number(env[field] ?? fallback)
    if (!Number.isSafeInteger(value) || value < 1 || value > max) throw Error('配置超出范围 ' + field)
    return value
  }
  function required(field: string, min = 1) {
    const raw = env[field] ?? ''
    if (!/^[!-~]+$/.test(raw) || raw.length < min || raw.length > 512)
      throw Error('配置缺失或无效 ' + field)
    return raw
  }
  const port = positive('SB_PORT', 8787, 65535),
    adminPort = positive('SB_ADMIN_PORT', 8788, 65535)
  if (port === adminPort) throw Error('两个端口必须不同')
  const base = {
    port,
    adminPort,
    database:
      env.SB_STORAGE === 'sqlite'
        ? mode === 'mock'
          ? 'data/traces.mock.sqlite'
          : 'data/traces.sqlite'
        : null,
    timeout: positive('SB_TIMEOUT_MS', 120000, 300000),
    idle: positive('SB_IDLE_MS', 30000, 300000),
    maxInFlight: positive('SB_CONCURRENCY', 8, 64),
    rpm: positive('SB_RPM', 60, 600),
  }
  if (!['memory', 'sqlite'].includes(env.SB_STORAGE ?? 'memory'))
    throw Error('SB_STORAGE 必须为 memory 或 sqlite')
  if (mode === 'mock')
    return {
      ...base,
      mode,
      egress: 'chat',
      key: 'local-demo',
      adminKey: 'local-inspect',
      models: [...scenarios.map((s) => 'demo-' + s.id), 'demo-bridge'],
    }
  const egress = env.SB_EGRESS ?? 'chat'
  if (egress !== 'chat' && egress !== 'messages') throw Error('SB_EGRESS 必须为 chat 或 messages')
  const key = required('SB_GATEWAY_KEY', 24),
    adminKey = required('SB_ADMIN_KEY', 24)
  const upstreamKey = required('NEW_API_KEY')
  if (new Set([key, adminKey, upstreamKey]).size !== 3) throw Error('三个密钥必须相互独立')
  const alias = env.SB_MODEL_ALIAS ?? 'ride-lab'
  if (!/^[\w.-]{1,64}$/.test(alias) || [key, adminKey, upstreamKey].includes(alias))
    throw Error('模型别名无效')
  if (!env.NEW_API_ORIGIN) throw Error('须明确配置 NEW_API_ORIGIN')
  let origin: URL
  try {
    origin = new URL(env.NEW_API_ORIGIN)
  } catch {
    throw Error('NEW_API_ORIGIN 地址无效')
  }
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname)
  if (
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    !(origin.protocol === 'https:' || (local && origin.protocol === 'http:'))
  )
    throw Error('NEW_API_ORIGIN 只允许 HTTPS 根地址或回环 HTTP 根地址，不要追加 /v1')
  if (local && [port, adminPort].includes(Number(origin.port || (origin.protocol === 'https:' ? 443 : 80))))
    throw Error('禁止把上游指向网关自己')
  return {
    ...base,
    mode,
    key,
    adminKey,
    models: [alias],
    egress,
    upstream: {
      url: origin.origin + (egress === 'messages' ? '/v1/messages' : '/v1/chat/completions'),
      key: upstreamKey,
      model: required('NEW_API_MODEL'),
    },
  }
}
