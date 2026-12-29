import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronRight,
  CircleHelp,
  Clock3,
  Code2,
  FileText,
  GitBranch,
  History,
  List,
  LoaderCircle,
  MessageSquareText,
  Network,
  PanelTop,
  Play,
  PlugZap,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Unplug,
  Waypoints,
  X,
  XCircle,
} from 'lucide-react'
import { scenarios, replay, type ReplayResult } from '../src/replay.ts'
import './style.css'

type Snapshot = { result: ReplayResult; created: Date; seq: number }
type Page = 'replay' | 'history'
const icons = [GitBranch, ShieldAlert, Unplug, MessageSquareText]
const byId = (id: string) => scenarios.find((s) => s.id === id)!
const command = (id: string) => 'pnpm replay ' + id
const duration = (ms: number) => (ms > 0 && ms < 0.01 ? '< 0.01 ms' : ms.toFixed(2) + ' ms')
const when = (date: Date) => date.toLocaleTimeString('zh-CN', { hour12: false })
const step = (i: number) => ({ '--step': i }) as CSSProperties

function Brand() {
  return (
    <div className="brand">
      <svg width="34" height="34" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <rect x="1" y="1" width="34" height="34" rx="10" fill="#112d3b" />
        <path
          d="M8 14h5c4 0 5 9 10 9h5M8 23h4c5 0 6-9 11-9h5"
          stroke="#6ce9cd"
          strokeWidth="2.6"
          strokeLinecap="round"
        />
        <path d="M8 9h6m8 19h6" stroke="#f3fffc" strokeWidth="2.6" strokeLinecap="round" />
      </svg>
      StreamBench
    </div>
  )
}

function Header({
  page,
  navigate,
  help,
}: {
  page: Page
  navigate: (page: Page) => void
  help: () => void
}) {
  return (
    <header className="header">
      <div className="wrap nav-inner">
        <Brand />
        <nav aria-label="工作区">
          <button aria-current={page === 'replay' ? 'page' : undefined} onClick={() => navigate('replay')}>
            <PanelTop />
            回放实验室
          </button>
          <button
            aria-current={page === 'history' ? 'page' : undefined}
            onClick={() => navigate('history')}
          >
            <History />
            运行历史
          </button>
        </nav>
        <div className="tools">
          <span className="mode">
            <i />
            离线演示
          </span>
          <button className="help" onClick={help} aria-label="使用说明">
            <CircleHelp />
            <span>使用说明</span>
          </button>
        </div>
      </div>
    </header>
  )
}

function Commands({ id, onRun, busy }: { id: string; onRun: () => void; busy: boolean }) {
  const [copy, setCopy] = useState<'ready' | 'copied' | 'manual'>('ready')
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (copy === 'copied') {
      const timer = setTimeout(() => setCopy('ready'), 2000)
      return () => clearTimeout(timer)
    }
  }, [copy])
  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(command(id))
      setCopy('copied')
    } catch {
      setCopy('manual')
      dialog.current?.showModal()
      dialog.current?.querySelector('input')?.select()
    }
  }
  return (
    <div className="commands">
      <button className="secondary" onClick={copyCommand} title={command(id)}>
        {copy === 'copied' ? <Check /> : <Terminal />}
        {copy === 'copied' ? '已复制命令' : '复制命令'}
      </button>
      <button className="main-btn" onClick={onRun} disabled={busy}>
        {busy ? <LoaderCircle className="spin" /> : <Play fill="currentColor" />}
        {busy ? '运行中…' : '重新运行'}
      </button>
      <dialog ref={dialog} onClose={() => setCopy('ready')} aria-label="复制命令">
        <div className="dialog-head">
          <h2>本地复现</h2>
          <button onClick={() => dialog.current?.close()} aria-label="关闭">
            <X />
          </button>
        </div>
        <p>复制这条命令，在已安装依赖的项目根目录执行。</p>
        <input aria-label="复现命令" onFocus={(e) => e.target.select()} readOnly value={command(id)} />
      </dialog>
    </div>
  )
}

function Diagram({ result }: { result: ReplayResult }) {
  const { fragments, calls, failedIndex } = result
  const indices = [...new Set(fragments.map((f) => f.index))].sort((a, b) => a - b)
  // Map each packet slot to its call slot. The two grids stay aligned at every width.
  const paths = fragments.map((f, i) => {
    const y0 = (100 * (i + 0.5)) / fragments.length
    const y1 = (100 * (indices.indexOf(f.index) + 0.5)) / indices.length
    return (
      <path
        key={i}
        className={'wire tint-' + f.index}
        style={step(i)}
        vectorEffect="non-scaling-stroke"
        d={'M 0 ' + y0 + ' C 45 ' + y0 + ' 55 ' + y1 + ' 100 ' + y1}
      />
    )
  })
  return (
    <div className="graph">
      <div className="graph-head">
        <span>
          到达顺序 <b>{fragments.length} 片</b>
        </span>
        <span>按 index 归组</span>
      </div>
      <div className="lanes">
        <ol aria-label="上游参数片段" className="sources">
          {fragments.map((f, i) => (
            <li key={i} className={'tint-' + f.index} style={step(i)}>
              <span className="serial">{String(i + 1).padStart(2, '0')}</span>
              <div className="packet">
                <span className="index">
                  <span>idx </span>
                  {f.index}
                </span>
                <code>{f.fragment}</code>
              </div>
            </li>
          ))}
        </ol>
        <svg viewBox="0 0 100 100" aria-hidden="true" preserveAspectRatio="none" className="wires">
          {paths}
        </svg>
        <div className="destinations">
          {indices.map((index) => {
            const call = calls.find((c) => c.index === index)
            const invalid = index === failedIndex || (!call && failedIndex === undefined)
            const raw =
              call?.arguments ??
              fragments
                .filter((f) => f.index === index)
                .map((f) => f.fragment)
                .join('')
            return (
              <div key={index} className={'outlet tint-' + index + (invalid ? ' invalid' : '')}>
                <div className="call-box">
                  <div className="call-head">
                    <span className="index">
                      <span>idx </span>
                      {index}
                    </span>
                    <code>{call?.name ?? 'get_rides'}</code>
                    {invalid ? (
                      <AlertTriangle aria-label="参数缺失" />
                    ) : call ? (
                      <CheckCircle2 aria-label="参数通过" />
                    ) : null}
                  </div>
                  <code className="assembled">{raw}</code>
                  {!call && <span className="call-hint">{invalid ? '参数不完整' : '本轮暂停交付'}</span>}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function FragmentList({ result }: { result: ReplayResult }) {
  return (
    <div className="packet-list">
      <table>
        <thead>
          <tr>
            <th>顺序</th>
            <th>调用序号</th>
            <th>参数片段</th>
          </tr>
        </thead>
        <tbody>
          {result.fragments.map((f, i) => (
            <tr key={i} className={'tint-' + f.index}>
              <td>{String(i + 1).padStart(2, '0')}</td>
              <td>
                <span className="index">index {f.index}</span>
              </td>
              <td>
                <code>{f.fragment || '""'}</code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function TextPreview({ result: r }: { result: ReplayResult }) {
  return (
    <div className="text-preview">
      <div className="text-run">
        <div>
          <FileText />
          已收到的正文
        </div>
        <p>{r.text || '没有可用的正文'}</p>
        <span className={r.ok ? 'status-ok' : 'status-bad'}>
          {r.ok ? <CheckCircle2 /> : <AlertTriangle />}
          {r.ok ? '已收到完整的结束标记' : '只保留部分内容，响应未正常结束'}
        </span>
      </div>
    </div>
  )
}

function Visual({ result: r, seq, animate }: { result: ReplayResult; seq: number; animate: boolean }) {
  const [raw, setRaw] = useState(false)
  const hasFragments = r.fragments.length > 0
  return (
    <section className="panel visual" aria-label="响应解析">
      <div className="panel-head">
        <h2>{hasFragments ? '参数重组' : '文本流回放'}</h2>
        {hasFragments ? (
          <div className="segmented" aria-label="展示方式">
            <button onClick={() => setRaw(false)} aria-pressed={!raw}>
              <Waypoints />
              流向图
            </button>
            <button onClick={() => setRaw(true)} aria-pressed={raw}>
              <List />
              片段
            </button>
          </div>
        ) : (
          <code className="small-label">text/event-stream</code>
        )}
      </div>
      <div className={'viewport' + (animate ? ' reveal' : '')} key={seq}>
        {hasFragments ? (
          raw ? (
            <FragmentList result={r} />
          ) : (
            <Diagram result={r} />
          )
        ) : (
          <TextPreview result={r} />
        )}
      </div>
      <div className="visual-note">
        <Code2 />
        <span>
          {hasFragments
            ? '同名工具按调用序号分别拼接，所有参数通过校验后才交付。'
            : '收到正文后继续检查流是否完整，单看 HTTP 状态无法确定结果。'}
        </span>
      </div>
    </section>
  )
}

function Result({ r, onCompare }: { r: ReplayResult; onCompare: (v: string) => void }) {
  const callCase = r.fragments.length > 0
  const msg = r.ok
    ? callCase
      ? '两组参数都已完整还原，可交付给应用。'
      : '文本完整，响应正常结束。'
    : callCase
      ? '调用 ' + (r.failedIndex ?? 1) + ' 的参数无法解析，本轮所有工具都未交付。'
      : '已收到部分正文，但流未正常结束。'
  const alternative = (
    { parallel: 'missing', missing: 'parallel', broken: 'text', text: 'broken' } as Record<string, string>
  )[r.id]!
  return (
    <aside className="panel diagnosis" aria-label="诊断结果">
      <div className="panel-head">
        <h2>诊断结果</h2>
        <Activity />
      </div>
      <div className="diagnosis-body">
        <div className={'summary ' + (r.ok ? 'good' : 'bad')} role="status">
          <strong>
            {r.ok ? <ShieldCheck /> : <ShieldAlert />}
            {r.ok ? '校验通过' : callCase ? '已拦截' : '流式中断'}
          </strong>
          <p>{msg}</p>
        </div>
        <dl>
          <div>
            <dt>上游 HTTP</dt>
            <dd>{r.upstreamStatus}</dd>
          </div>
          <div>
            <dt>下游 HTTP</dt>
            <dd className={r.downstreamStatus >= 400 ? 'status-bad' : ''}>{r.downstreamStatus}</dd>
          </div>
          <div>
            <dt>交付工具</dt>
            <dd>{r.calls.length} 次</dd>
          </div>
          <div>
            <dt>本地回放耗时</dt>
            <dd>{duration(r.durationMs)}</dd>
          </div>
        </dl>
        {!r.ok && <code className="error-code">{r.code}</code>}
        <button className="compare" onClick={() => onCompare(alternative)}>
          {r.ok ? '模拟' : '对照'}
          {byId(alternative).title}
          <ArrowRight />
        </button>
      </div>
    </aside>
  )
}

function Timeline({ result: r }: { result: ReplayResult }) {
  return (
    <section className="panel timeline">
      <div className="timeline-head">
        <h2>事件轨迹</h2>
        <span>{r.events.length} 个事件</span>
      </div>
      <ol>
        {r.events.map((item, i) => {
          const bad = !r.ok && i === r.events.length - 1
          return (
            <li key={i} className={bad ? 'last-bad' : ''}>
              <div>{bad ? <XCircle /> : <Check />}</div>
              <span>{item}</span>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

function HistoryPage({ history, onSelect }: { history: Snapshot[]; onSelect: (s: Snapshot) => void }) {
  return (
    <>
      <div className="title-row">
        <div>
          <h1>运行历史</h1>
          <p>仅在当前页面保留最近 30 次回放。刷新后清空。</p>
        </div>
      </div>
      <div className="panel history-list">
        {history.length === 0 && <p>暂无运行记录</p>}
        {history.map((s) => (
          <button key={s.seq} onClick={() => onSelect(s)}>
            <span className="history-name">
              <code>#{String(s.seq).padStart(2, '0')}</code>
              {byId(s.result.id).title}
            </span>
            <span className={s.result.ok ? 'status-ok' : 'status-bad'}>
              {s.result.ok ? <CheckCircle2 /> : <XCircle />}
              {s.result.ok ? '通过' : '异常'}
            </span>
            <span className="history-stat">
              HTTP {s.result.upstreamStatus} <ArrowRight />
              {s.result.downstreamStatus}
            </span>
            <span className="history-stat">{duration(s.result.durationMs)}</span>
            <time>{when(s.created)}</time>
            <ChevronRight />
          </button>
        ))}
      </div>
    </>
  )
}

function App() {
  const [page, setPage] = useState<Page>('replay')
  const [selected, setSelected] = useState('parallel')
  const [current, setCurrent] = useState<Snapshot | null>(null)
  const [history, setHistory] = useState<Snapshot[]>([])
  const [running, setRunning] = useState(false)
  const [error, setError] = useState(false)
  const [animate, setAnimate] = useState(false)
  const info = useRef<HTMLDialogElement>(null)
  const next = useRef(0)
  const version = useRef(0)
  async function run(id: string, manual = true) {
    const ticket = ++version.current
    setSelected(id)
    setRunning(true)
    setError(false)
    try {
      const result = await replay(id)
      if (ticket !== version.current) return
      const snapshot = { result, created: new Date(), seq: ++next.current }
      setAnimate(manual)
      setCurrent(snapshot)
      setHistory((h) => [snapshot, ...h].slice(0, 30))
    } catch {
      if (ticket === version.current) setError(true)
    } finally {
      if (ticket === version.current) setRunning(false)
    }
  }
  useEffect(() => {
    void run('parallel', false)
  }, [])
  function inspect(s: Snapshot) {
    version.current++
    setRunning(false)
    setError(false)
    setAnimate(false)
    setSelected(s.result.id)
    setCurrent(s)
    setPage('replay')
    window.scrollTo(0, 0)
  }
  return (
    <>
      <Header page={page} navigate={setPage} help={() => info.current?.showModal()} />
      <main className="wrap">
        {page === 'history' ? (
          <HistoryPage history={history} onSelect={inspect} />
        ) : (
          <>
            <div className="title-row">
              <div>
                <h1>工具调用回放</h1>
                <p>{byId(selected).description}</p>
              </div>
              <Commands key={selected} id={selected} onRun={() => run(selected)} busy={running} />
            </div>
            <div className="cases" role="group" aria-label="切换合成样例">
              {scenarios.map((s, i) => {
                const Icon = icons[i] ?? Network
                return (
                  <button key={s.id} aria-pressed={selected === s.id} onClick={() => run(s.id)}>
                    <Icon />
                    {s.title}
                    <span>{selected === s.id ? <Check /> : String(i + 1).padStart(2, '0')}</span>
                  </button>
                )
              })}
            </div>
            {error ? (
              <div className="notice" role="alert">
                未能运行样例，请重新运行。
              </div>
            ) : current && current.result.id === selected ? (
              <div className="results">
                <Visual result={current.result} seq={current.seq} animate={animate} />
                <Result r={current.result} onCompare={run} />
                <Timeline result={current.result} />
              </div>
            ) : (
              <div className="notice">
                <LoaderCircle className="spin" />
                正在解析样例…
              </div>
            )}
          </>
        )}
        <footer>
          <span>
            <PlugZap />
            合成数据，在浏览器内运行
          </span>
          {current && page === 'replay' && (
            <button onClick={() => setPage('history')}>
              <Clock3 />第 {current.seq} 次回放　{when(current.created)}
              <ChevronRight />
            </button>
          )}
        </footer>
      </main>
      <dialog ref={info} aria-label="使用说明">
        <div className="dialog-head">
          <h2>使用说明</h2>
          <button onClick={() => info.current?.close()} aria-label="关闭">
            <X />
          </button>
        </div>
        <h3>
          <Waypoints />
          查看回放
        </h3>
        <p>选择样例即可运行。对照“并行调用”和“参数缺片”，观察为什么一个调用失败会阻止本轮全部工具交付。</p>
        <h3>
          <RotateCcw />
          本地复现
        </h3>
        <p>在安装过依赖的项目根目录执行当前样例命令。</p>
        <code className="help-command">{command(selected)}</code>
        <h3>
          <PlugZap />
          离线模式
        </h3>
        <p>本页将合成的上游事件送入协议解析器，不会请求云模型或执行真实工具。耗时仅指本地处理时间。</p>
      </dialog>
    </>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
