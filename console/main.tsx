import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowUpRight,
  ChevronRight,
  CircleAlert,
  FlaskConical,
  KeyRound,
  LayoutDashboard,
  ListFilter,
  LoaderCircle,
  LockKeyhole,
  PanelLeft,
  Play,
  RefreshCw,
  Server,
  Settings2,
  Unplug,
  Workflow,
} from 'lucide-react'
import {
  getSnapshot,
  offline,
  runTest,
  type CheckSpec,
  type Snapshot,
  type Trace,
} from '../src/console-api.ts'
import { Overview, Requests, TraceDetail } from './overview.tsx'
import { Tests, Setup, SettlementGuide } from './tools.tsx'
import { begin, complete, interrupt, type Runs } from './runs.ts'
import { clock } from './shared.tsx'
import { exampleTraces, snapshot } from '../src/console-offline.ts'
import { Brand } from '../src/brand.tsx'
import './style.css'

// The downloadable offline edition includes its own replay page.
const replayData = offline ? document.getElementById('embedded-replay')?.textContent : null
const replayUrl = replayData
  ? URL.createObjectURL(new Blob([JSON.parse(replayData)], { type: 'text/html;charset=utf-8' }))
  : './replay.html'

const pages = {
  overview: { title: '概览', icon: LayoutDashboard },
  requests: { title: '请求记录', icon: ListFilter },
  tests: { title: '兼容性测试', icon: FlaskConical },
  setup: { title: '接入与配置', icon: Settings2 },
}
type Page = keyof typeof pages

function Console() {
  const [page, setPage] = useState<Page>('overview')
  const [data, setData] = useState<Snapshot | undefined>(() => (offline ? snapshot() : undefined))
  const [showSamples, setShowSamples] = useState(false)
  const [locked, setLocked] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [time, setTime] = useState(0)
  const [selected, setSelected] = useState<Trace>()
  const [running, setRunning] = useState('')
  const [history, setHistory] = useState<Runs>({})
  const key = useRef<string | undefined>(undefined)
  const inflight = useRef<AbortController | undefined>(undefined)
  const batch = useRef<AbortController | undefined>(undefined)

  function lock() {
    batch.current?.abort()
    batch.current = undefined
    inflight.current?.abort()
    inflight.current = undefined
    setBusy(false)
    setRunning('')
    key.current = undefined
    setLocked(true)
    setData(undefined)
    setHistory({})
    setSelected(undefined)
    setError('')
  }

  async function refresh(credential = key.current) {
    if (inflight.current) return
    const controller = new AbortController()
    inflight.current = controller
    setBusy(true)
    try {
      const next = await getSnapshot(credential, controller.signal)
      if (controller.signal.aborted) return
      key.current = credential
      setData(next)
      setTime(Date.now())
      setLocked(false)
      setError('')
    } catch (e) {
      if (controller.signal.aborted) return
      if (e instanceof Error && e.message === 'unauthorized') {
        lock()
        if (credential) setError('管理密钥无效，请重试。')
      } else setError('无法获取网关状态。请检查本地管理服务后刷新。')
    } finally {
      if (inflight.current === controller) {
        setBusy(false)
        inflight.current = undefined
      }
    }
  }

  useEffect(() => {
    if (!offline) void refresh()
    return () => {
      batch.current?.abort()
      inflight.current?.abort()
      batch.current = undefined
      inflight.current = undefined
    }
  }, [])
  useEffect(() => {
    if (offline || !data || running || locked) return
    const timer = setInterval(() => {
      if (!document.hidden && !batch.current) void refresh()
    }, 15000)
    return () => clearInterval(timer)
  }, [data, running, locked])

  async function run(specs: CheckSpec[]) {
    if (
      !data ||
      locked ||
      batch.current ||
      !specs.length ||
      (specs.length > 1 && specs.some((s) => s.paid))
    )
      return
    // A status refresh that predates a run must not overwrite the post-run snapshot.
    inflight.current?.abort()
    inflight.current = undefined
    setBusy(false)
    const controller = new AbortController()
    batch.current = controller
    setHistory((prev) => begin(prev, specs))
    setShowSamples(false)
    setError('')
    let current = specs[0]
    try {
      for (current of specs) {
        setRunning(current.id)
        const result = await runTest(current.id, key.current, controller.signal, data.limits.timeoutMs)
        if (controller.signal.aborted) return
        const at = Date.now()
        setHistory((prev) => complete(prev, result, at))
      }
      await refresh()
    } catch (e) {
      if (controller.signal.aborted) return
      if (e instanceof Error && e.message === 'unauthorized') lock()
      else {
        const interrupted = current.id
        setHistory((prev) => interrupt(prev, interrupted))
        setError('测试请求未完成。请先刷新记录，核实网关连接及请求状态。')
      }
    } finally {
      if (batch.current === controller) {
        batch.current = undefined
        setRunning('')
      }
    }
  }

  function navigate(next: Page) {
    setPage(next)
    window.scrollTo(0, 0)
  }

  if (!data)
    return (
      <main className="gate">
        <section className="panel">
          <Brand />
          {locked ? (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void refresh(String(new FormData(e.currentTarget).get('admin')))
                e.currentTarget.reset()
              }}
            >
              <h1>登录网关控制台</h1>
              <p>使用本机 SB_ADMIN_KEY 登录。管理密钥只在当前页面的内存中使用。</p>
              <label className="search">
                <KeyRound />
                <input
                  aria-label="管理密钥"
                  required
                  name="admin"
                  placeholder="输入管理密钥"
                  type="password"
                  autoComplete="off"
                />
              </label>
              {error && (
                <p role="alert" className="negative">
                  {error}
                </p>
              )}
              <button className="primary" disabled={busy}>
                连接管理服务
              </button>
            </form>
          ) : error ? (
            <>
              <p role="alert">{error}</p>
              <button className="secondary" onClick={() => void refresh()} disabled={busy}>
                <RefreshCw />
                重新连接
              </button>
            </>
          ) : (
            <p>正在获取网关状态…</p>
          )}
        </section>
      </main>
    )

  const settlement = !offline && data.fixture === 'agent-settlement-lab'
  const timing = !offline ? 'gateway' : showSamples || !data.traces.length ? 'seed' : 'browser'
  const traces = timing === 'seed' ? exampleTraces() : data.traces
  const offlineNote =
    timing === 'seed'
      ? '预置 ' + traces.length + ' 条合成记录，耗时均为示例。运行测试可查看浏览器实测。'
      : '最近 ' + traces.length + ' 次浏览器解析实测，不含预置记录和网络传输。'
  const title = (id: Page) => (settlement && id === 'tests' ? '联调指引' : pages[id].title)
  const mode = settlement ? '合成联调' : data.mode === 'mock' ? '模拟模式' : 'New API'
  const headline = {
    overview: '网关概览',
    requests: '请求记录',
    tests: title('tests'),
    setup: '接入与配置',
  }[page]
  const subtitle = {
    overview: offline
      ? offlineNote
      : '统计最近 ' + data.traces.length + ' 条请求，按最终交付状态判定成功。',
    requests: offline ? offlineNote : '最多显示最近 100 条记录，点击任意一行查看脱敏详情。',
    tests: offline
      ? '用固定数据在浏览器内验证协议解析，不会连接真实模型。'
      : settlement
        ? '出行结算实验室使用专用的本机合成上游，不调用真实模型。'
        : data.mode === 'mock'
          ? '通过本机网关验证协议与异常处理，使用模拟上游。'
          : '通过本机网关验证 New API 连通性。',
    setup: settlement
      ? '联调配置由本机结算脚本提供，仅接受工作台的调查请求。'
      : '以下配置只读。修改本地环境变量后，重启网关生效。',
  }[page]
  const test = () => navigate('tests')
  const browse = () => {
    navigate('requests')
    if (settlement) void refresh()
  }

  return (
    <div className="layout">
      <aside>
        <Brand />
        <nav aria-label="工作区">
          <small>工作区</small>
          {(Object.keys(pages) as Page[]).map((id) => {
            const item = pages[id]
            return (
              <button key={id} aria-current={page === id ? 'page' : undefined} onClick={() => navigate(id)}>
                <item.icon />
                {title(id)}
              </button>
            )
          })}
        </nav>
        <div className="labs">
          <small>开发工具</small>
          <a href={replayUrl} target="_blank" rel="noopener noreferrer">
            <Workflow />
            回放实验室
            <ArrowUpRight />
          </a>
        </div>
        <div className="environment">
          <span>{offline ? <Unplug /> : <Server />}</span>
          <div>
            <b>{offline ? '离线沙盒' : mode}</b>
            <small>{offline ? '无外部请求' : '127.0.0.1:' + data.port}</small>
          </div>
        </div>
      </aside>
      <div className="workspace">
        <header>
          <div className="crumb">
            <PanelLeft />
            网关控制台
            <ChevronRight />
            <b>{title(page)}</b>
          </div>
          <div className="header-actions">
            <a
              href={replayUrl}
              className={'mobile-replay' + (offline ? '' : ' live')}
              rel="noopener noreferrer"
              target="_blank"
              aria-label="回放实验室"
            >
              <span>回放实验室</span> <ArrowUpRight />
            </a>
            {!offline && (
              <>
                <span className="updated">{clock(time)} 更新</span>
                <button
                  aria-label="刷新状态"
                  title="刷新状态"
                  disabled={busy || !!running}
                  onClick={() => void refresh()}
                  className="square"
                >
                  <RefreshCw className={busy ? 'spin' : ''} />
                </button>
              </>
            )}
            <span className={'mode ' + (error ? 'warn' : 'ok')}>
              <i />
              {offline ? '离线演示' : error ? '请检查连接' : mode}
            </span>
            {key.current && (
              <button className="square" onClick={lock} aria-label="锁定控制台" title="锁定控制台">
                <LockKeyhole />
              </button>
            )}
          </div>
        </header>
        <main>
          <div className="row heading">
            <div>
              <h1>{headline}</h1>
              <p>{subtitle}</p>
            </div>
            {page === 'overview' && (
              <button className="primary" onClick={test}>
                {running ? <LoaderCircle className="spin" /> : <Play />}
                {settlement ? '查看联调指引' : '查看测试用例'}
              </button>
            )}
          </div>
          {error && (
            <p role="alert" className="notice">
              <CircleAlert />
              {error}
            </p>
          )}
          {(data.storage.mode === 'degraded' || data.storage.dropped > 0) && (
            <p className="notice">
              <CircleAlert />
              记录存储异常，部分历史数据可能缺失。
            </p>
          )}
          {offline && data.traces.length > 0 && (page === 'overview' || page === 'requests') && (
            <div className="tabs source-tabs" role="group" aria-label="计时来源">
              <button aria-pressed={!showSamples} onClick={() => setShowSamples(false)}>
                浏览器实测
              </button>
              <button aria-pressed={showSamples} onClick={() => setShowSamples(true)}>
                预置示例
              </button>
            </div>
          )}
          {page === 'overview' && (
            <Overview
              traces={traces}
              timing={timing}
              settlement={settlement}
              open={setSelected}
              browse={browse}
              test={test}
            />
          )}
          {page === 'requests' && (
            <Requests key={timing} traces={traces} open={setSelected} test={test} settlement={settlement} />
          )}
          {page === 'tests' &&
            (settlement ? (
              <SettlementGuide browse={browse} />
            ) : (
              <Tests data={data} open={setSelected} running={running} run={run} history={history} />
            ))}
          {page === 'setup' && <Setup data={data} browse={browse} />}
        </main>
      </div>
      {selected && (
        <TraceDetail
          trace={selected}
          settlement={settlement}
          timing={timing}
          close={() => setSelected(undefined)}
        />
      )}
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<Console />)
