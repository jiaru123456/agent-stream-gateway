import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Copy, X } from 'lucide-react'
import type { Trace } from '../src/console-api.ts'

export const routes = {
  chat: 'Chat',
  messages: 'Messages',
  'chat-to-messages': 'Chat → Messages',
}
export const routeName = (trace: Trace) => (trace.path ? routes[trace.path] : '未路由')

export const clock = (at: number) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false })
export const ms = (value: number | undefined) =>
  value === undefined ? '—' : (value > 0 && value < 1 ? '< 1' : Math.round(value)) + ' ms'
export const success = (trace: Trace) => trace.outcome === 'ok'

const labels: Record<string, string> = {
  ok: '成功',
  truncated: '已截断',
  invalid_tool_arguments: '参数异常',
  schema_mismatch: '格式异常',
  incomplete_stream: '流中断',
  empty_response: '空结果',
  response_id_mismatch: '响应 ID 冲突',
  upstream_error: '上游异常',
  timeout: '超时',
  upstream_rate_limit: '上游限流',
  local_rate_limit: '本地限流',
  refused: '已拒答',
  cancelled: '已取消',
}
export function Outcome({ trace }: { trace: Trace }) {
  return (
    <span className={'pill ' + (success(trace) ? 'ok' : 'warn')} title={trace.outcome}>
      <i />
      {labels[trace.outcome] ?? '异常'}
    </span>
  )
}

export function CopyButton({ text, label = '复制' }: { text: string; label?: string }) {
  const [message, setMessage] = useState('')
  useEffect(() => {
    if (!message) return
    const timer = setTimeout(() => setMessage(''), 2200)
    return () => clearTimeout(timer)
  }, [message])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      const area = document.createElement('textarea')
      area.value = text
      area.style.cssText = 'position:fixed;left:-100vw;top:0'
      ;(document.querySelector('dialog[open]') ?? document.body).appendChild(area)
      area.select()
      try {
        if (!document.execCommand('copy')) throw Error()
      } catch {
        setMessage('请手动复制')
        return
      } finally {
        area.remove()
      }
    }
    setMessage('已复制')
  }
  return (
    <button onClick={copy} className="copy" aria-live="polite">
      {message === '已复制' ? <Check /> : <Copy />}
      {message || label}
    </button>
  )
}

export function Modal({
  title,
  close,
  drawer = false,
  children,
}: {
  title: string
  close: () => void
  drawer?: boolean
  children: ReactNode
}) {
  const modal = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = modal.current!
    node.showModal()
    return () => node.close()
  }, [])
  return (
    <dialog
      aria-label={title}
      className={drawer ? 'drawer' : ''}
      ref={modal}
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div className="modal-inner">
        <div className="row">
          <h2>{title}</h2>
          <button className="square" aria-label="关闭" onClick={close}>
            <X />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  )
}
