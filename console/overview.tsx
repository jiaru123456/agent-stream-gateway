import { useState } from 'react'
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  Clock3,
  Layers3,
  Network,
  Search,
  ShieldCheck,
  Timer,
  Wrench,
} from 'lucide-react'
import type { Trace } from '../src/console-api.ts'
import { clock, CopyButton, Modal, ms, Outcome, routeName, routes, success } from './shared.tsx'

type Timing = 'gateway' | 'browser' | 'seed'
type Dataset = { settlement: boolean; timing: Timing }
type Entries = { traces: Trace[]; open: (trace: Trace) => void }

function Latency({ traces, open, timing }: Entries & { timing: Timing }) {
  const [hover, setHover] = useState<number | null>(null)
  const series = traces.slice(0, 32).reverse()
  const maxValue = Math.max(1, ...series.map((t) => t.durationMs))
  const divider = 10 ** Math.floor(Math.log10(maxValue / 4))
  const step = Math.max(1, Math.ceil(maxValue / 4 / divider) * divider)
  const points = series.map((trace, i) => ({
    x: series.length === 1 ? 50 : (100 * i) / (series.length - 1),
    y: 100 - (25 * trace.durationMs) / step,
    trace,
  }))
  const line = points.map(({ x, y }) => x + ',' + y).join(' ')
  const active = hover === null ? undefined : points[hover]
  const ticks = points.filter(
    (_, i) =>
      i === points.length - 1 ||
      (i % Math.ceil(points.length / 5) === 0 && i <= points.length - 1 - Math.ceil(points.length / 8)),
  )
  return (
    <section className="panel latency">
      <div className="row">
        <h2>
          {timing === 'seed' ? '示例耗时' : timing === 'browser' ? '浏览器解析耗时' : '请求耗时'}{' '}
          <small>ms</small>
        </h2>
        <div className="keys">
          <span>
            <i />
            成功
          </span>
          <span>
            <i />
            异常
          </span>
        </div>
      </div>
      <div className="plot" onMouseLeave={() => setHover(null)}>
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="rule" style={{ bottom: i * 25 + '%' }}>
            <span>{i * step}</span>
          </div>
        ))}
        {points.length > 1 && (
          <svg viewBox="0 0 100 100" aria-hidden="true" preserveAspectRatio="none">
            <defs>
              <linearGradient id="fill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#13baa3" stopOpacity=".24" />
                <stop offset="100%" stopColor="#13baa3" stopOpacity=".015" />
              </linearGradient>
            </defs>
            <polygon points={'0,100 ' + line + ' 100,100'} fill="url(#fill)" />
            <polyline
              points={line}
              stroke="var(--accent)"
              fill="none"
              strokeWidth="2.3"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
        )}
        {ticks.map(({ x, trace }) => (
          <span key={trace.id} className="tick" style={{ left: x + '%' }}>
            {clock(trace.at)}
          </span>
        ))}
        {points.map(({ x, y, trace }, i) => (
          <button
            key={trace.id}
            className={
              'sample ' + (!success(trace) ? 'failed ' : '') + (active?.trace === trace ? 'hovered' : '')
            }
            tabIndex={-1}
            aria-label={clock(trace.at) + ' ' + ms(trace.durationMs) + ' ' + trace.outcome}
            style={{ left: x + '%', width: Math.min(25, 100 / Math.max(1, points.length - 1)) + '%' }}
            onMouseEnter={() => setHover(i)}
            onClick={() => open(trace)}
          >
            <i style={{ top: y + '%' }} />
          </button>
        ))}
        {active && (
          <div
            className="tip"
            style={{ left: Math.max(14, Math.min(85, active.x)) + '%', top: active.y > 50 ? '0' : '60%' }}
          >
            <strong>{ms(active.trace.durationMs)}</strong>
            <span>
              {clock(active.trace.at)} · {routeName(active.trace)}
            </span>
          </div>
        )}
      </div>
      <footer>最近 {series.length} 次请求 · 点击数据点查看详情</footer>
    </section>
  )
}

function Distribution({ traces }: { traces: Trace[] }) {
  const colors = ['#0a9e8e', '#4368b1', '#90dac9', '#a9b5c0']
  const names = [...Object.values(routes), '未路由']
  const counts = names.map((name) => traces.filter((t) => routeName(t) === name).length)
  const series = counts
    .map((count, i) => ({
      name: names[i],
      count,
      color: colors[i],
      size: (count / traces.length) * 100,
      offset: (counts.slice(0, i).reduce((s, c) => s + c, 0) / traces.length) * 100,
    }))
    .filter(({ name, count }) => name !== '未路由' || count > 0)
  const gap = series.filter(({ count }) => count > 0).length > 1 ? 0.625 : 0
  return (
    <section className="panel distribution">
      <h2>协议分布</h2>
      <div className="donut-layout">
        <div className="donut">
          <svg viewBox="0 0 120 120" aria-hidden="true">
            {series
              .filter((s) => s.count > 0)
              .map((s) => (
                <circle
                  key={s.name}
                  cx="60"
                  cy="60"
                  r="51"
                  pathLength="100"
                  strokeWidth="13"
                  fill="none"
                  stroke={s.color}
                  strokeDasharray={s.size - gap + ' 100'}
                  strokeDashoffset={-s.offset}
                />
              ))}
          </svg>
          <strong>{traces.length}</strong>
          <small>请求</small>
        </div>
        <div className="legend">
          {series.map((s) => (
            <div key={s.name} className="row">
              <i style={{ background: s.color }} />
              <span>{s.name}</span>
              <b>{s.count}</b>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}

export function Overview({
  traces,
  open,
  browse,
  test,
  settlement,
  timing,
}: { browse: () => void; test: () => void } & Entries & Dataset) {
  const count = traces.length
  const forwarded = traces.filter(
    (t) =>
      t.outcome !== 'cancelled' &&
      (t.upstreamStatus !== null || ['timeout', 'upstream_unavailable'].includes(t.outcome)),
  )
  const passed = forwarded.filter(success).length
  const p95 = traces.map((t) => t.durationMs).sort((a, b) => a - b)[Math.ceil(count * 0.95) - 1]
  const stats = [
    {
      label: '请求总数',
      value: count,
      hint: traces.filter((t) => t.stream).length + ' 次流式请求',
      icon: Layers3,
    },
    {
      label: '成功率',
      value: forwarded.length ? ((100 * passed) / forwarded.length).toFixed(1) + '%' : '—',
      hint: forwarded.length + ' 次转发中 ' + (forwarded.length - passed) + ' 次异常',
      icon: CircleCheck,
    },
    {
      label: timing === 'seed' ? '示例 P95' : timing === 'browser' ? '解析 P95' : 'P95 耗时',
      value: ms(p95),
      hint: timing === 'seed' ? '预置模拟耗时' : timing === 'browser' ? '浏览器内解析' : '请求端到端耗时',
      icon: Timer,
    },
    {
      label: '工具交付数',
      value: traces.reduce((n, t) => n + t.toolCount, 0),
      hint: traces.filter((t) => t.toolCount > 0).length + ' 次请求交付工具',
      icon: Wrench,
    },
  ]
  return (
    <>
      <div className="stats">
        {stats.map((s) => (
          <div className="panel stat" key={s.label}>
            <div className="row">
              <span>{s.label}</span>
              <span className="glyph">
                <s.icon />
              </span>
            </div>
            <strong>{s.value}</strong>
            <small>{s.hint}</small>
          </div>
        ))}
      </div>
      {count > 0 ? (
        <>
          <div className="charts">
            <Latency traces={traces} open={open} timing={timing} />
            <Distribution traces={traces} />
          </div>
          <section className="panel table-panel">
            <div className="row panel-title">
              <h2>最近请求</h2>
              <button className="link" onClick={browse}>
                查看全部 <ArrowRight />
              </button>
            </div>
            <TraceTable traces={traces.slice(0, 5)} open={open} />
          </section>
        </>
      ) : (
        <Empty test={test} settlement={settlement} />
      )}
    </>
  )
}

function Empty({ test, settlement }: { test: () => void; settlement: boolean }) {
  return (
    <div className="panel empty">
      <Network />
      <h2>等待首个请求</h2>
      <p>
        {settlement
          ? '请先在出行结算实验室发起一次只读调查，再刷新请求记录。'
          : '通过客户端发送请求，或前往兼容性测试选择一个用例。'}
      </p>
      <button className="secondary" onClick={test}>
        {settlement ? '查看联调指引' : '查看测试用例'} <ArrowRight />
      </button>
    </div>
  )
}

function TraceTable({ traces, open }: Entries) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>请求时间</th>
            <th>模型别名</th>
            <th>协议</th>
            <th>传输</th>
            <th>下游 HTTP</th>
            <th>结果</th>
            <th>耗时</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {traces.map((t) => (
            <tr key={t.id} onClick={() => open(t)}>
              <td>
                <span className="mono">{clock(t.at)}</span>
              </td>
              <td>
                <code className="alias" title={t.alias}>
                  {t.alias ?? '—'}
                </code>
              </td>
              <td>{routeName(t)}</td>
              <td>
                <span className="wire">{t.stream ? 'SSE' : 'JSON'}</span>
              </td>
              <td>{t.downstreamStatus || '—'}</td>
              <td>
                <Outcome trace={t} />
              </td>
              <td>{ms(t.durationMs)}</td>
              <td>
                <button aria-label={'查看请求 ' + t.id} className="arrow">
                  <ChevronRight />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function Requests({
  traces,
  open,
  test,
  settlement,
}: Entries & { test: () => void; settlement: boolean }) {
  const [filter, setFilter] = useState('all')
  const [path, setPath] = useState('')
  const [search, setSearch] = useState('')
  const [index, setIndex] = useState(0)
  const selected = traces.filter(
    (t) =>
      (filter === 'all' || (filter === 'ok') === success(t)) &&
      (!path || t.path === path) &&
      [t.alias, t.id, t.outcome].some((s) => s?.toLowerCase().includes(search.trim().toLowerCase())),
  )
  const pages = Math.max(1, Math.ceil(selected.length / 12))
  const page = Math.min(index, pages - 1)
  if (!traces.length) return <Empty test={test} settlement={settlement} />
  return (
    <section className="panel table-panel">
      <div className="filters">
        <label className="search">
          <Search />
          <input
            aria-label="搜索记录"
            placeholder="搜索模型、请求 ID 或结果码"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value)
              setIndex(0)
            }}
          />
        </label>
        <select
          aria-label="协议"
          value={path}
          onChange={(e) => {
            setPath(e.target.value)
            setIndex(0)
          }}
        >
          <option value="">全部协议</option>
          {Object.entries(routes).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <select
          aria-label="结果"
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value)
            setIndex(0)
          }}
        >
          <option value="all">全部结果</option>
          <option value="ok">成功</option>
          <option value="error">异常</option>
        </select>
      </div>
      <TraceTable traces={selected.slice(page * 12, page * 12 + 12)} open={open} />
      {!selected.length && (
        <div className="empty">
          <p>没有匹配的记录</p>
          <button
            className="link"
            onClick={() => {
              setFilter('all')
              setPath('')
              setSearch('')
            }}
          >
            清空筛选
          </button>
        </div>
      )}
      <div className="row pager">
        <span>共 {selected.length} 条记录</span>
        <button
          className="square"
          aria-label="上一页"
          disabled={page === 0}
          onClick={() => setIndex(page - 1)}
        >
          <ChevronLeft />
        </button>
        {page + 1} / {pages}
        <button
          className="square"
          aria-label="下一页"
          disabled={page + 1 === pages}
          onClick={() => setIndex(page + 1)}
        >
          <ChevronRight />
        </button>
      </div>
    </section>
  )
}

export function TraceDetail({
  trace: t,
  close,
  settlement,
  timing,
}: { trace: Trace; close: () => void } & Dataset) {
  return (
    <Modal title="请求详情" close={close} drawer>
      <div className="row trace-title">
        <span>
          <Clock3 />
          {new Date(t.at).toLocaleString('zh-CN', { hour12: false })}
        </span>
        <Outcome trace={t} />
      </div>
      <div className="trace-id">
        <div className="row">
          <small>请求 ID</small>
          <CopyButton text={t.id} />
        </div>
        <code>{t.id}</code>
      </div>
      <h3>路由</h3>
      <dl className="kv">
        <dt>模型别名</dt>
        <dd>{t.alias ?? '—'}</dd>
        <dt>上游类型</dt>
        <dd>{settlement ? '合成联调' : t.route === 'mock' ? '本地模拟' : 'New API'}</dd>
        <dt>请求协议</dt>
        <dd>
          {routeName(t)} · {t.stream ? 'SSE' : 'JSON'}
        </dd>
        <dt>上游 HTTP</dt>
        <dd>{t.upstreamStatus || '—'}</dd>
        <dt>下游 HTTP</dt>
        <dd>{t.downstreamStatus || '—'}</dd>
      </dl>
      <h3>交付结果</h3>
      <dl className="kv">
        <dt>结果码</dt>
        <dd>
          <code>{t.outcome}</code>
        </dd>
        <dt>工具交付数</dt>
        <dd>{t.toolCount}</dd>
        {t.failedIndex !== undefined && (
          <>
            <dt>失败工具索引</dt>
            <dd>{t.failedIndex}</dd>
          </>
        )}
        <dt>{timing === 'seed' ? '示例首包' : timing === 'browser' ? '解析首帧' : '首包耗时'}</dt>
        <dd>{ms(t.firstMs)}</dd>
        <dt>{timing === 'seed' ? '示例总耗时' : timing === 'browser' ? '浏览器解析耗时' : '总耗时'}</dt>
        <dd>{ms(t.durationMs)}</dd>
        <dt>输入 / 输出 Tokens</dt>
        <dd>
          {t.inputTokens ?? '—'} / {t.outputTokens ?? '—'}
        </dd>
      </dl>
      {!success(t) && t.downstreamStatus === 200 && (
        <p className="notice">HTTP 200 仅代表响应已开始。请同时检查流内错误与结束标志。</p>
      )}
      <p className="privacy">
        <ShieldCheck />
        记录不含消息正文、工具参数和密钥。破折号表示未采集或不适用。
      </p>
    </Modal>
  )
}
