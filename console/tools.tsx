import { useState } from 'react'
import {
  ArrowRight,
  Check,
  CircleAlert,
  CircleCheck,
  Code2,
  LoaderCircle,
  Play,
  ShieldCheck,
} from 'lucide-react'
import { offline, type Snapshot, type CheckSpec, type Trace, type Path } from '../src/console-api.ts'
import { clock, CopyButton, Modal, ms, routes } from './shared.tsx'
import type { Runs } from './runs.ts'

const states = { queued: '等待运行', interrupted: '未完成', skipped: '未执行' }

export function Tests({
  data,
  open,
  run,
  running,
  history,
}: {
  data: Snapshot
  open: (trace: Trace) => void
  run: (specs: CheckSpec[]) => void
  running: string
  history: Runs
}) {
  const [confirmation, setConfirmation] = useState<CheckSpec>()
  const checks = data.checks
  const free = checks.every((c) => !c.paid)
  const latest = checks.map((c) => history[c.id])
  const started = latest.some(Boolean)
  const passed = latest.filter((s) => s?.result?.ok).length
  const interrupted = latest.filter((s) => s?.state === 'interrupted').length
  const skipped = latest.filter((s) => s?.state === 'skipped').length
  return (
    <>
      <div className="panel run-summary row">
        <div>
          <h2 aria-live="polite">
            {started
              ? '已通过 ' + passed + ' / ' + checks.length + ' 项'
              : '共 ' + checks.length + ' 个用例'}
          </h2>
          {(interrupted > 0 || skipped > 0) && (
            <p className="negative">
              {interrupted} 项未完成，{skipped} 项未执行
            </p>
          )}
          <p>
            {free
              ? '故障用例在捕获预期异常时通过。运行后可查看对应请求。'
              : '每次只发送一个固定的短文本请求。请先确认上游计费规则。'}
          </p>
        </div>
        {free && checks.length > 0 && (
          <button className="primary" disabled={!!running} onClick={() => run(checks)}>
            {running ? <LoaderCircle className="spin" /> : <Play />}
            {running ? '正在运行' : '运行全部'}
          </button>
        )}
      </div>
      <section className="panel test-list">
        {checks.map((spec, i) => {
          const item = latest[i]
          const result = item?.result
          const trace = data.traces.find((t) => t.id === result?.traceId)
          const busy = running === spec.id
          return (
            <article className="test" key={spec.id}>
              <span
                className={
                  'test-icon ' +
                  (result ? (result.ok ? 'ok' : 'warn') : item?.state === 'interrupted' ? 'warn' : '')
                }
              >
                {busy ? (
                  <LoaderCircle className="spin" />
                ) : item?.state === 'interrupted' ? (
                  <CircleAlert />
                ) : result ? (
                  result.ok ? (
                    <CircleCheck />
                  ) : (
                    <CircleAlert />
                  )
                ) : (
                  String(i + 1).padStart(2, '0')
                )}
              </span>
              <div className="test-info">
                <h3>
                  {spec.label} <span className="wire">{routes[spec.path]}</span>
                </h3>
                <p>{spec.description}</p>
                <small>预期 · {spec.expected}</small>
                {item && item.state !== 'complete' && !busy && (
                  <div className="test-outcome">
                    <b className={item.state === 'interrupted' ? 'negative' : ''}>{states[item.state]}</b>
                  </div>
                )}
                {result && item?.state === 'complete' && !busy && (
                  <div className="test-outcome">
                    <b className={result.ok ? 'positive' : 'negative'}>{result.ok ? '通过' : '未通过'}</b>
                    {!result.ok && <span className="negative">{result.reason}</span>}
                    {(result.ok || result.outcome !== 'ok') && <code>{result.outcome}</code>} ·{' '}
                    {ms(result.durationMs)} · {clock(item.at)}
                    {trace && (
                      <button className="link" onClick={() => open(trace)}>
                        请求详情 <ArrowRight />
                      </button>
                    )}
                  </div>
                )}
              </div>
              <button
                className="secondary"
                disabled={!!running}
                onClick={() => (spec.paid ? setConfirmation(spec) : run([spec]))}
              >
                <Play />
                {busy
                  ? '运行中'
                  : spec.paid
                    ? '确认并运行…'
                    : result || item?.state === 'interrupted'
                      ? '重新运行'
                      : '运行'}
              </button>
            </article>
          )
        })}
      </section>
      <p className="privacy">
        <ShieldCheck />
        本页仅显示当前会话的最近测试结果。
        {offline ? '耗时为浏览器内解析时间，不含网络传输。' : '请求摘要将进入网关记录。'}
      </p>
      {confirmation && (
        <Modal title="确认发送至 New API" close={() => setConfirmation(undefined)}>
          <p>
            将通过 {routes[confirmation.path]} 发送一次固定文本请求，最多生成 32 个输出
            token。上游可能按用量计费。取消进行中的请求后，上游已处理的部分仍可能产生费用。
          </p>
          <pre className="payload">Reply with OK only.</pre>
          <div className="dialog-buttons">
            <button className="secondary" onClick={() => setConfirmation(undefined)}>
              取消
            </button>
            <button
              className="primary"
              onClick={() => {
                setConfirmation(undefined)
                run([confirmation])
              }}
            >
              确认发送一次
            </button>
          </div>
        </Modal>
      )}
    </>
  )
}

function snippet(data: Snapshot, path: Path) {
  const messages = path === 'messages'
  const url = 'http://127.0.0.1:' + data.port + '/v1/' + (messages ? 'messages' : 'chat/completions')
  const token = data.mode === 'mock' ? 'local-demo' : '$SB_GATEWAY_KEY'
  const model =
    data.mode === 'mock' ? (path === 'chat-to-messages' ? 'demo-bridge' : 'demo-text') : data.models[0]
  const args = [
    'curl -N ' + url,
    '-H "Content-Type: application/json"',
    messages ? '-H "x-api-key: ' + token + '"' : '-H "Authorization: Bearer ' + token + '"',
    ...(messages ? ['-H "anthropic-version: 2023-06-01"'] : []),
    "-d '" +
      JSON.stringify({
        model,
        stream: true,
        max_tokens: 32,
        messages: [{ role: 'user', content: '你好' }],
      }) +
      "'",
  ]
  return args.join(' \\\n  ')
}

export function SettlementGuide({ browse }: { browse: () => void }) {
  return (
    <section className="panel setup">
      <div className="row">
        <h2>核对财务调查的调用记录</h2>
        <span className="pill ok">合成联调</span>
      </div>
      <p>本机脚本模拟模型响应，不连接外部模型，不产生模型费用。通用文本探测已停用。</p>
      <ol>
        <li>
          打开出行结算实验室工作台，默认地址为 <code>http://127.0.0.1:8765/</code>，实际端口以启动日志为准。
        </li>
        <li>选择 RL-0531，点击「这笔差额怎么来的？」，在「调用明细」中复制网关追踪号。</li>
        <li>打开请求记录，按追踪号搜索。第一轮交付两个查询调用，第二轮交付一个整理调用。</li>
      </ol>
      <div className="tabs">
        <button className="link" onClick={browse}>
          查看请求记录 <ArrowRight />
        </button>
      </div>
    </section>
  )
}

export function Setup({ data, browse }: { data: Snapshot; browse: () => void }) {
  const [selected, setSelected] = useState<Path>()
  const path = selected && data.paths.includes(selected) ? selected : data.paths[0]
  const example = snippet(data, path)
  const mock = data.mode === 'mock'
  const settlement = !offline && data.fixture === 'agent-settlement-lab'
  const { storage, limits } = data
  return (
    <>
      {settlement ? (
        <SettlementGuide browse={browse} />
      ) : (
        <section className="panel setup">
          <div className="row">
            <h2>调用示例</h2>
            <span className="wire">
              <Code2 /> cURL
            </span>
          </div>
          <p>
            {offline
              ? '离线页面未启动网关。请先在项目目录运行 pnpm dev，再在另一个终端执行示例。'
              : mock
                ? '请求在本机使用模拟数据，不访问外部服务。'
                : '请在终端中设置 SB_GATEWAY_KEY 后执行。示例将访问已配置的上游，可能产生费用。'}
          </p>
          <div className="tabs">
            {data.paths.map((p) => (
              <button key={p} aria-pressed={path === p} onClick={() => setSelected(p)}>
                {routes[p]}
              </button>
            ))}
          </div>
          <div className="terminal">
            <CopyButton text={example} label="复制命令" />
            <pre>{example}</pre>
          </div>
        </section>
      )}
      <div className="config-grid">
        <section className="panel setup">
          <div className="row">
            <h2>网关配置</h2>
            <span className="pill ok">
              <i />
              {offline ? '示例配置' : '管理接口已连接'}
            </span>
          </div>
          <dl className="kv">
            <dt>监听地址</dt>
            <dd>
              <code>127.0.0.1:{data.port}</code>
            </dd>
            <dt>管理端口</dt>
            <dd>{data.adminPort}</dd>
            <dt>上游类型</dt>
            <dd>{settlement ? '合成联调' : mock ? '本地模拟' : 'New API'}</dd>
            <dt>记录存储</dt>
            <dd>{{ memory: '内存', sqlite: 'SQLite', degraded: '已降级至内存' }[storage.mode]}</dd>
            <dt>丢弃记录</dt>
            <dd>{storage.dropped}</dd>
            <dt>速率上限</dt>
            <dd>{limits.rpm} 次 / 分钟</dd>
            <dt>并发上限</dt>
            <dd>{limits.concurrency}</dd>
            <dt>超时时间</dt>
            <dd>{limits.timeoutMs / 1000} 秒</dd>
          </dl>
        </section>
        <section className="panel setup">
          <h2>路由与凭据</h2>
          <h3>模型别名</h3>
          <div className="models">
            {data.models.map((m) => (
              <code key={m}>{m}</code>
            ))}
          </div>
          <h3>可用协议</h3>
          <div className="models">
            {data.paths.map((p) => (
              <span key={p}>
                <Check />
                {routes[p]}
              </span>
            ))}
          </div>
          <dl className="kv">
            <dt>SB_GATEWAY_KEY</dt>
            <dd>••••••••</dd>
            <dt>SB_ADMIN_KEY</dt>
            <dd>••••••••</dd>
            <dt>NEW_API_KEY</dt>
            <dd>{mock || settlement ? '未使用' : '••••••••'}</dd>
          </dl>
        </section>
      </div>
      {!settlement && (
        <details className="panel setup">
          <summary>如何接入自有 New API</summary>
          <ol>
            <li>
              在本地复制 <code>.env.example</code> 为 <code>.env</code>。设置 <code>SB_MODE=new-api</code>。
            </li>
            <li>
              分别生成独立的 <code>SB_GATEWAY_KEY</code>、<code>SB_ADMIN_KEY</code>，各至少 24
              位。保留独立的上游密钥。
            </li>
            <li>
              填写可信的根地址 <code>NEW_API_ORIGIN</code>（不含 /v1）、<code>NEW_API_KEY</code> 和授权模型{' '}
              <code>NEW_API_MODEL</code>。
            </li>
            <li>
              用 <code>SB_MODEL_ALIAS</code> 设置本地别名。根据模型能力把 <code>SB_EGRESS</code> 设为{' '}
              <code>chat</code> 或 <code>messages</code>。
            </li>
            <li>
              重启网关，使用管理密钥登录，确认费用后手动运行连通性测试。不要将本地配置和密钥提交到仓库。
            </li>
          </ol>
        </details>
      )}
    </>
  )
}
