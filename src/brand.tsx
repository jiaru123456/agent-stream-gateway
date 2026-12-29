import './brand.css'

export function Brand() {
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
      <span className="wordmark">
        Agent Stream <span>Gateway</span>
      </span>
      <span className="compact-name" lang="zh-CN">
        AI 智能网关
      </span>
    </div>
  )
}
